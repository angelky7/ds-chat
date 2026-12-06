import { Inflate } from 'fflate'

const READ_CHUNK_BYTES = 256 * 1024
// 控制每轮同步解压的工作量；输出交给调用方保存后才继续读取。
// 8KB 时每个图片会产生上百次 yield 与 Blob 创建，在手机上明显拖慢导入。
const INFLATE_CHUNK_BYTES = 64 * 1024
/**
 * 不超过这个体积的归档整体读进内存后再解析。
 *
 * 每个条目都要读若干次局部头（本地文件头、名字、额外字段、data descriptor），
 * 几百个条目就是上千次 `File.slice().arrayBuffer()`；这条路径在实测里占了导入
 * 读取阶段的绝大部分。整包读一次之后所有读取都变成内存 subarray。
 *
 * 上限按设备内存分档：iOS Safari 不暴露 `navigator.deviceMemory`，
 * 一律按最保守的 24 MB 处理（iPhone 的标签页内存上限远小于桌面）；
 * 桌面与安卓上内存充裕时放宽到 48 MB，换取更少的 File.slice 往返。
 * 超过上限仍走分块读，内存占用有界。
 */
const SLURP_LIMIT_BYTES = 24 * 1024 * 1024

const slurpLimit = (): number => {
  const memory = (navigator as { deviceMemory?: number }).deviceMemory
  return typeof memory === 'number' && memory >= 4 ? SLURP_LIMIT_BYTES * 2 : SLURP_LIMIT_BYTES
}

/** ZIP 结构损坏或使用了不支持的特性 */
export class ArchiveError extends Error {
  constructor() {
    super('Invalid or unsupported history archive')
    this.name = 'ArchiveError'
  }
}

const invalid = (): never => {
  throw new ArchiveError()
}

/** 本地文件头签名 PK\x03\x04，用于在解析前区分 ZIP 与其他文件。 */
export const isZipFile = async (file: File) => {
  const bytes = new Uint8Array(await file.slice(0, 4).arrayBuffer())
  return bytes.length === 4 && bytes.every((byte, index) => byte === [0x50, 0x4b, 3, 4][index])
}

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** 标准 CRC32 单字节表。 */
const crcByteTable = (() => {
  const table = new Uint32Array(256)
  for (let value = 0; value < 256; value++) {
    let crc = value
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    table[value] = crc >>> 0
  }
  return table
})()

/**
 * CRC32 分块查表：一次处理 8 字节，手机上大归档的逐字节循环开销明显更低。
 * 四张表由「处理 4 个 0 字节」的线性变换按字节位置生成，可与逐字节算法逐位对齐。
 */
const crcBlockTables = (() => {
  const zeroByte = (crc: number) => ((crc >>> 8) ^ crcByteTable[crc & 0xff]) >>> 0
  const fourZeroBytes = (value: number) => {
    let crc = value >>> 0
    for (let index = 0; index < 4; index++) {
      crc = zeroByte(crc)
    }
    return crc >>> 0
  }
  return [0, 1, 2, 3].map((position) => {
    const table = new Uint32Array(256)
    for (let value = 0; value < 256; value++) {
      table[value] = fourZeroBytes((value << (position * 8)) >>> 0)
    }
    return table
  })
})()

const updateCrc = (crc: number, bytes: Uint8Array): number => {
  const view = viewOf(bytes)
  const eight = (value: number) =>
    (crcBlockTables[3][value >>> 24] ^
      crcBlockTables[2][(value >>> 16) & 0xff] ^
      crcBlockTables[1][(value >>> 8) & 0xff] ^
      crcBlockTables[0][value & 0xff]) >>>
    0
  let offset = 0
  for (; offset + 8 <= bytes.length; offset += 8) {
    crc = eight((crc ^ view.getUint32(offset, true)) >>> 0)
    crc = eight((crc ^ view.getUint32(offset + 4, true)) >>> 0)
  }
  for (; offset < bytes.length; offset++) {
    crc = ((crc >>> 8) ^ crcByteTable[(crc ^ bytes[offset]) & 0xff]) >>> 0
  }
  return crc >>> 0
}

type ReadBytes = (start: number, length: number) => Promise<Uint8Array>

/**
 * 小归档整体读入：把成百上千次 File.slice 变成内存 subarray。
 * 大归档退回按需分块读，避免一次性占用过多内存。
 */
const makeReader = async (file: File): Promise<{ read: ReadBytes }> => {
  if (file.size <= slurpLimit()) {
    const all = new Uint8Array(await file.arrayBuffer())
    return {
      read: async (start, length) => {
        if (start < 0 || length < 0 || start + length > all.length) {
          invalid()
        }
        return all.subarray(start, start + length)
      },
    }
  }
  return makeWindowedReader(file)
}

const readBytes = async (file: File, start: number, length: number) => {
  if (start < 0 || length < 0 || start + length > file.size) {
    invalid()
  }
  const bytes = new Uint8Array(await file.slice(start, start + length).arrayBuffer())
  if (bytes.length !== length) {
    invalid()
  }
  return bytes
}

/** 滚动窗口大小：比条目数据块大，顺序读取时能命中大多数请求。 */
const WINDOW_BYTES = 2 * 1024 * 1024

/**
 * 大归档用的窗口读取器。
 *
 * 直接按需 `File.slice` 时，每个条目的若干次局部头读取就是一次系统调用，
 * 几百个条目能把读取阶段拖到整体读入的 3 倍以上。这里保留一个 2 MB 的滚动窗口：
 * 顺序读取几乎全部命中内存，跨窗口时才重新读一次，内存占用与归档大小无关。
 */
const makeWindowedReader = (file: File): { read: ReadBytes } => {
  let windowStart = -1
  let window: Uint8Array = new Uint8Array(0)
  const read: ReadBytes = async (start, length) => {
    if (start < 0 || length < 0 || start + length > file.size) {
      invalid()
    }
    // 超过窗口的请求（大条目数据块）直接读，避免为了它把整个窗口作废。
    if (length > WINDOW_BYTES) {
      return readBytes(file, start, length)
    }
    const end = start + length
    if (windowStart < 0 || start < windowStart || end > windowStart + window.length) {
      const from = Math.max(0, Math.min(start, file.size - WINDOW_BYTES))
      const to = Math.min(file.size, from + WINDOW_BYTES)
      window = new Uint8Array(await file.slice(from, to).arrayBuffer())
      windowStart = from
    }
    return window.subarray(start - windowStart, end - windowStart)
  }
  return { read }
}

/** ZIP64、分卷与加密文件不属于导出格式，一律拒绝。 */
const checkExtra = (bytes: Uint8Array) => {
  const view = viewOf(bytes)
  let offset = 0
  while (offset < bytes.length) {
    if (offset + 4 > bytes.length || view.getUint16(offset, true) === 1) {
      invalid()
    }
    offset += 4 + view.getUint16(offset + 2, true)
    if (offset > bytes.length) {
      invalid()
    }
  }
}

const decodePath = (bytes: Uint8Array, flags: number) => {
  // 非 UTF-8 编码的 ZIP 文件名仅接受 ASCII，确保附件路径解码准确。
  if (!(flags & 0x800) && bytes.some((byte) => byte > 0x7f)) {
    invalid()
  }
  const path = new TextDecoder('utf-8', { fatal: true }).decode(bytes).normalize('NFC')
  if (!path || path.includes('\\') || path.includes('\0') || /^[A-Za-z]:/.test(path)) {
    invalid()
  }
  const parts = (path.endsWith('/') ? path.slice(0, -1) : path).split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    invalid()
  }
  return path
}

type Entry = {
  path: string
  name: Uint8Array
  flags: number
  method: number
  crc: number
  compressedSize: number
  size: number
  offset: number
}

const readDirectory = async (read: ReadBytes, fileSize: number): Promise<{ entries: Entry[]; offset: number }> => {
  if (fileSize < 22) {
    invalid()
  }
  const tailStart = Math.max(0, fileSize - 22 - 0xffff)
  const tail = await read(tailStart, fileSize - tailStart)
  const tailView = viewOf(tail)
  let end = tail.length - 22
  while (
    end >= 0 &&
    (tailView.getUint32(end, true) !== 0x06054b50 ||
      end + 22 + tailView.getUint16(end + 20, true) !== tail.length)
  ) {
    end--
  }
  if (end < 0) {
    invalid()
  }
  const count = tailView.getUint16(end + 10, true)
  const size = tailView.getUint32(end + 12, true)
  const offset = tailView.getUint32(end + 16, true)
  if (
    tailView.getUint16(end + 4, true) !== 0 ||
    tailView.getUint16(end + 6, true) !== 0 ||
    tailView.getUint16(end + 8, true) !== count ||
    count === 0xffff ||
    size === 0xffffffff ||
    offset === 0xffffffff ||
    offset + size !== tailStart + end
  ) {
    invalid()
  }
  const entries: Entry[] = []
  const paths = new Set<string>()
  // 中心目录通常只有几十 KB；一次读入可避免每个条目发起 2～3 次 File.slice().arrayBuffer()。
  // 异常大的目录退回逐段读取，避免一次分配过多内存。
  const directory =
    size <= 16 * 1024 * 1024 ? await read(offset, size) : null
  const readDirectoryBytes = async (position: number, length: number) => {
    if (position < 0 || length < 0 || position + length > size) {
      invalid()
    }
    return directory
      ? directory.subarray(position, position + length)
      : read(offset + position, length)
  }
  let cursor = 0
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > size) {
      invalid()
    }
    const view = viewOf(await readDirectoryBytes(cursor, 46))
    if (view.getUint32(0, true) !== 0x02014b50) {
      invalid()
    }
    const flags = view.getUint16(8, true)
    const method = view.getUint16(10, true)
    const compressedSize = view.getUint32(20, true)
    const entrySize = view.getUint32(24, true)
    const nameLength = view.getUint16(28, true)
    const extraLength = view.getUint16(30, true)
    const next = cursor + 46 + nameLength + extraLength + view.getUint16(32, true)
    const entryOffset = view.getUint32(42, true)
    // 只允许 deflate 选项、data descriptor 与 UTF-8 标志。
    if (
      flags & ~0x80e ||
      (method !== 0 && method !== 8) ||
      compressedSize === 0xffffffff ||
      entrySize === 0xffffffff ||
      (method === 0 && compressedSize !== entrySize) ||
      entryOffset >= offset ||
      view.getUint16(34, true) !== 0 ||
      ((view.getUint32(38, true) >>> 16) & 0xf000) === 0xa000 ||
      next > size
    ) {
      invalid()
    }
    const name = await readDirectoryBytes(cursor + 46, nameLength)
    const path = decodePath(name, flags)
    // 目录和同名文件也不能互相覆盖。
    const identity = path.endsWith('/') ? path.slice(0, -1) : path
    if (paths.has(identity) || (path.endsWith('/') && entrySize !== 0)) {
      invalid()
    }
    paths.add(identity)
    checkExtra(await readDirectoryBytes(cursor + 46 + nameLength, extraLength))
    entries.push({
      path,
      name,
      flags,
      method,
      crc: view.getUint32(16, true),
      compressedSize,
      size: entrySize,
      offset: entryOffset,
    })
    cursor = next
  }
  if (cursor !== size) {
    invalid()
  }
  return { entries: entries.sort((a, b) => a.offset - b.offset), offset }
}

const readEntryOffset = async (read: ReadBytes, entry: Entry, boundary: number) => {
  if (entry.offset + 30 > boundary) {
    invalid()
  }
  const view = viewOf(await read(entry.offset, 30))
  const nameLength = view.getUint16(26, true)
  const extraLength = view.getUint16(28, true)
  const start = entry.offset + 30 + nameLength + extraLength
  const end = start + entry.compressedSize
  if (
    view.getUint32(0, true) !== 0x04034b50 ||
    view.getUint16(6, true) !== entry.flags ||
    view.getUint16(8, true) !== entry.method ||
    nameLength !== entry.name.length ||
    end > boundary
  ) {
    invalid()
  }
  for (const [position, expected] of [
    [14, entry.crc],
    [18, entry.compressedSize],
    [22, entry.size],
  ]) {
    const actual = view.getUint32(position, true)
    if (actual !== expected && (!(entry.flags & 8) || actual !== 0)) {
      invalid()
    }
  }
  const metadata = await read(entry.offset + 30, nameLength + extraLength)
  if (entry.name.some((byte, index) => byte !== metadata[index])) {
    invalid()
  }
  checkExtra(metadata.subarray(nameLength))
  if (entry.flags & 8) {
    if (end + 12 > boundary) {
      invalid()
    }
    const descriptor = viewOf(await read(end, Math.min(16, boundary - end)))
    const shift = descriptor.getUint32(0, true) === 0x08074b50 ? 4 : 0
    if (
      shift + 12 > descriptor.byteLength ||
      descriptor.getUint32(shift, true) !== entry.crc ||
      descriptor.getUint32(shift + 4, true) !== entry.compressedSize ||
      descriptor.getUint32(shift + 8, true) !== entry.size
    ) {
      invalid()
    }
  }
  return start
}

/**
 * 导入读取策略：
 * - `legacy`：每次按需读取（旧实现），内存占用最小，条目多时较慢；
 * - `fast`：小归档整体读入 / 大归档 2MB 滚动窗口，快得多但会多占一点内存。
 * 设置页分别对应「导入」与「快速导入（beta）」两个入口。
 */
export type ArchiveReadMode = 'legacy' | 'fast'

export type ArchiveEntry = {
  path: string
  size: number
  stream: AsyncIterable<Uint8Array>
}

/** 导入进度回调：已解压字节数与归档解压后的总字节数 */
export type ArchiveBytesReporter = (loaded: number, total: number) => void

/**
 * 按条目在文件中的物理顺序逐条、逐块解压，跳过目录条目。
 * 调用方必须消费完当前条目的数据，再请求下一个条目。
 * 传入 onBytes 时按解压后的字节数汇报进度，总量取自中央目录声明的解压后大小。
 */
export async function* readArchive(
  file: File,
  onBytes?: ArchiveBytesReporter,
  mode: ArchiveReadMode = 'fast'
): AsyncGenerator<ArchiveEntry> {
  const reader =
    mode === 'fast'
      ? await makeReader(file)
      : { read: (start: number, length: number) => readBytes(file, start, length) }
  const directory = await readDirectory(reader.read, file.size)
  // 目录条目不计入总量：它们没有数据，也不产出 ArchiveEntry。
  const total = directory.entries.reduce(
    (sum, entry) => (entry.path.endsWith('/') ? sum : sum + entry.size),
    0
  )
  let completedBytes = 0
  for (const [index, entry] of directory.entries.entries()) {
    const boundary = directory.entries[index + 1]?.offset ?? directory.offset
    const start = await readEntryOffset(reader.read, entry, boundary)
    if (entry.path.endsWith('/')) {
      continue
    }
    let completed = false
    const stream = async function* (): AsyncGenerator<Uint8Array> {
      let written = 0
      let crc = 0xffffffff
      const pending: Uint8Array[] = []
      const append = (chunk: Uint8Array) => {
        written += chunk.length
        if (written > entry.size) {
          invalid()
        }
        crc = updateCrc(crc, chunk)
        if (chunk.length) {
          pending.push(chunk)
        }
        // 进度按已消费的原始字节报，调用方负责节流。
        onBytes?.(completedBytes + written, total)
      }
      const inflate = entry.method === 8 ? new Inflate(append) : null
      for (let offset = 0; offset < entry.compressedSize; offset += READ_CHUNK_BYTES) {
        const chunk = await readBytes(
          file,
          start + offset,
          Math.min(READ_CHUNK_BYTES, entry.compressedSize - offset)
        )
        if (!inflate) {
          append(chunk)
          yield* pending.splice(0)
          continue
        }
        for (let cursor = 0; cursor < chunk.length; cursor += INFLATE_CHUNK_BYTES) {
          const end = Math.min(cursor + INFLATE_CHUNK_BYTES, chunk.length)
          inflate.push(chunk.subarray(cursor, end), offset + end === entry.compressedSize)
          // yield 暂停解压，等待调用方完成异步写入；不缓存整个条目。
          yield* pending.splice(0)
        }
      }
      if (inflate && entry.compressedSize === 0) {
        inflate.push(new Uint8Array(), true)
        yield* pending.splice(0)
      }
      if (written !== entry.size || (crc ^ 0xffffffff) >>> 0 !== entry.crc) {
        invalid()
      }
      completed = true
    }
    yield { path: entry.path, size: entry.size, stream: stream() }
    if (!completed) {
      invalid()
    }
    completedBytes += entry.size
  }
}

/**
 * 读出一个条目的原始字节。会话 JSON 直接解码文本，图片直接入库存字节，
 * 都不需要再包一层 Blob 再转回来（大归档里这层往返是整份拷贝）。
 */
export const readEntryBytes = async (entry: ArchiveEntry): Promise<Uint8Array> => {
  // 一次性分配目标缓冲区，避免每个解压分片都创建一个 Blob（手机上开销很大）。
  const bytes = new Uint8Array(entry.size)
  let offset = 0
  for await (const chunk of entry.stream) {
    bytes.set(chunk as Uint8Array<ArrayBufferLike>, offset)
    offset += chunk.length
  }
  return bytes
}

/** 读出整个条目的 Blob；仅在确实需要 Blob 的调用点使用。 */
export const readEntry = async (entry: ArchiveEntry): Promise<Blob> =>
  new Blob([(await readEntryBytes(entry)) as Uint8Array<ArrayBuffer>])

/** 不需要的条目也要读完，以校验大小与 CRC。 */
export const skipEntry = async (entry: ArchiveEntry): Promise<void> => {
  const reader = entry.stream[Symbol.asyncIterator]()
  while (!(await reader.next()).done) {
    // 丢弃数据。
  }
}
