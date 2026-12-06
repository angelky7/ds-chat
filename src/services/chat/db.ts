import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'
import { sanitizeSession } from './sanitize.js'

/** IndexedDB 存储结构版本；新增或调整存储、索引时递增。 */
const DB_VERSION = 11

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/**
 * IndexedDB 里的实际记录：iOS Safari 无法把 Blob 结构化克隆进 object store
 * （报 "Error preparing Blob/File data to be stored in object store"），改存 eager 的
 * ArrayBuffer + MIME；读取时再拼回 Blob。保留 blob 字段以兼容旧版本写入的记录。
 * 存储结构（keyPath、store 名）未变，因此不需要升级 DB_VERSION。
 */
type StoredBlob = {
  id: string
  buffer?: ArrayBuffer
  mimeType?: string
  blob?: Blob
}

const toRecord = async (file: StoredFile): Promise<StoredBlob> => ({
  id: file.id,
  buffer: await file.blob.arrayBuffer(),
  mimeType: file.blob.type,
})

const blobOf = (record: StoredBlob | undefined): Blob | undefined =>
  record?.buffer ? new Blob([record.buffer], { type: record.mimeType }) : record?.blob

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type StoredSessionSummary = SessionSummary & { fileIds: string[] }

interface ChatDB extends DBSchema {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredBlob }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredBlob }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: [
    ...new Set(
      session.messages.flatMap((message) =>
        message.role === 'user' ? message.files.map((file) => file.id) : []
      )
    ),
  ],
})

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

// 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>('chat-demo', DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      // 初始化当前格式需要的存储与索引，不迁移旧消息。
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx.objectStore('sessionSummaries')
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    },
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary)

export const loadSession = async (id: string): Promise<Session | undefined> => {
  const session = await (await getDB()).get('sessions', id)
  return session ? sanitizeSession(session) : undefined
}

export const saveSession = async (
  session: Session,
  files: StoredFile[] = [],
  /**
   * 事务开始后、写入前再校验一次：整库替换（导入/清空）可能在排队与真正落地之间完成，
   * 若不在这里复核，旧快照会盖进新库（表现为「导入后多出一条旧会话」）。
   * 同步回调，IDB 事务内不能 await 非 IDB 的 Promise。
   */
  shouldCommit?: () => boolean
): Promise<void> => {
  const summary = storedSummary(session)
  // Blob → ArrayBuffer 必须在开事务前完成：事务里 await 非 IDB 的 Promise 会自动提交而失效。
  const records = await Promise.all(files.map(toRecord))
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  if (shouldCommit && !shouldCommit()) {
    // 已被整库替换作废：直接放弃本次写入，正式数据保持替换后的结果
    tx.abort()
    return
  }
  await Promise.all([
    (async () => {
      try {
        for (const file of records) {
          await tx.objectStore('files').put(file)
        }
        await tx.objectStore('sessions').put(session)
        await tx.objectStore('sessionSummaries').put(summary)
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 未打开的会话也可重命名，只读取该会话，原子更新详情和列表。 */
export const renameSession = async (id: string, title: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (session) {
          session.title = title
          await sessions.put(session)
          await tx.objectStore('sessionSummaries').put(storedSummary(session))
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/**
 * 置顶/取消置顶：未打开的会话也要能操作，所以直接改库。
 * 会话正文与列表元数据必须同事务写，否则下次保存会用旧 pinned 覆盖列表。
 */
export const setSessionPinned = async (id: string, pinned: boolean): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (!session) {
          return
        }
        const next: Session = { ...session, pinned }
        await sessions.put(next)
        await tx.objectStore('sessionSummaries').put(storedSummary(next))
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/**
 * 只读遍历全部会话：搜索用。用游标逐条读取，避免把所有会话一次性读进内存。
 * visit 返回 false 时提前结束（只读事务会被中止，不产生副作用）。
 */
export const forEachSession = async (
  visit: (session: Session) => boolean | undefined
): Promise<void> => {
  const database = await getDB()
  const tx = database.transaction('sessions', 'readonly')
  // 提前结束时事务被 abort，tx.done 会 reject；这里统一吞掉
  const done = tx.done.catch(() => undefined)
  let stopped = false
  for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
    if (visit(sanitizeSession(cursor.value as Session)) === false) {
      stopped = true
      break
    }
  }
  if (stopped) {
    abortTransaction(tx)
  }
  await done
}

/** 删除会话，仅清理已无会话引用的本地原件；远端文件不删。 */
export const deleteSession = async (sessionId: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const summary = await summaries.get(sessionId)
        await tx.objectStore('sessions').delete(sessionId)
        await summaries.delete(sessionId)
        for (const id of summary?.fileIds ?? []) {
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  const records = await Promise.all(files.map(toRecord))
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...records.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

/**
 * 导入用：直接写已解压好的字节，避免「Uint8Array → Blob → arrayBuffer」两次整份拷贝。
 * 大归档里每张图片都要走这一趟，拷贝与 Blob 分配在手机上开销明显。
 */
export const saveStagingFilesRaw = async (
  records: { id: string; bytes: Uint8Array; mimeType: string }[]
): Promise<void> => {
  if (records.length === 0) {
    return
  }
  const tx = (await getDB()).transaction('filesStaging', 'readwrite')
  const store = tx.objectStore('filesStaging')
  await Promise.all([
    ...records.map((record) => {
      // subarray 的 buffer 可能更大，按实际范围切出精确的 ArrayBuffer
      const buffer = record.bytes.buffer.slice(
        record.bytes.byteOffset,
        record.bytes.byteOffset + record.bytes.byteLength
      ) as ArrayBuffer
      return store.put({ id: record.id, buffer, mimeType: record.mimeType })
    }),
    tx.done,
  ])
}

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  blobOf(await (await getDB()).get('files', id))

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

export const addStagingSession = async (session: Session): Promise<void> => {
  await (await getDB()).add('sessionsStaging', session)
}

/** 批量写入会话：一个事务完成一组，手机上逐条开事务会明显拖慢导入。 */
export const addStagingSessions = async (sessions: Session[]): Promise<void> => {
  if (sessions.length === 0) {
    return
  }
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([...sessions.map((session) => tx.store.add(session)), tx.done])
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/**
 * 旧导入路径用：图片位于会话 JSON 之后，全部读完后回填具体 MIME，
 * 保留归档给出的 isImage 标识。会遍历并重写会话记录，因此只在 legacy 模式下调用。
 */
export const updateStagingFileTypes = async (types: ReadonlyMap<string, string>): Promise<void> => {
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([
    (async () => {
      for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
        const session = cursor.value
        let changed = false
        for (const message of session.messages) {
          if (message.role !== 'user') {
            continue
          }
          for (const file of message.files) {
            const type = types.get(file.id) ?? ''
            if (file.mimeType !== type) {
              file.mimeType = type
              changed = true
            }
          }
        }
        if (changed) {
          await cursor.update(session)
        }
      }
    })(),
    tx.done,
  ])
}

/**
 * 导入完成后用暂存替换正式数据：同一事务中替换会话、摘要和原件，并清空暂存。
 * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
 * `onProgress` 按搬移的记录条数（会话 + 原件各一条）汇报，供导入进度弹窗使用。
 *
 * 写入不再逐条 `await`：IDB 事务本身按请求顺序执行，逐条等待只是多出几千次
 * 微任务往返；把写入 promise 收集起来与 `tx.done` 一起等待即可，错误照常整体回滚。
 */
export const commitStaging = async (
  onProgress?: (done: number, total: number) => void,
  mode: 'legacy' | 'fast' = 'fast'
): Promise<SessionSummary[]> => {
  const database = await getDB()
  // 先数一遍总量：两个 count 都走索引计数，比搬移本身便宜得多。
  const total = onProgress
    ? (await database.count('sessionsStaging')) + (await database.count('filesStaging'))
    : 0
  let moved = 0
  const summaries: SessionSummary[] = []
  // 每攒到这么多写入就先等一次：既避免逐条 await 的微任务往返，
  // 也不会在几十万条记录的归档上把成千上万个 promise 全堆在内存里（iOS 上尤其重要）。
  const FLUSH_EVERY = 256
  const pending: Promise<unknown>[] = []
  const drain = async () => {
    if (pending.length >= FLUSH_EVERY) {
      await Promise.all(pending.splice(0))
    }
  }
  const tx = database.transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
    try {
      const target = tx.objectStore(to)
      await target.clear()
      if (to === 'sessions') {
        await tx.objectStore('sessionSummaries').clear()
      }
      for (
        let cursor = await tx.objectStore(from).openCursor();
        cursor;
        cursor = await cursor.continue()
      ) {
        // 旧路径保持「逐条等待」，行为与改造前完全一致；
        // 新路径只排队、批量等待，减少几千次微任务往返。
        if (mode === 'legacy') {
          await target.put(cursor.value)
        } else {
          pending.push(target.put(cursor.value))
        }
        moved += 1
        onProgress?.(moved, total)
        if (to === 'sessions') {
          const summary = storedSummary(cursor.value as Session)
          if (mode === 'legacy') {
            await tx.objectStore('sessionSummaries').put(summary)
          } else {
            pending.push(tx.objectStore('sessionSummaries').put(summary))
          }
          summaries.push(toSessionSummary(summary))
        }
        if (mode === 'fast') {
          await drain()
        }
      }
      await tx.objectStore(from).clear()
    } catch (error) {
      // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
      abortTransaction(tx)
      throw error
    }
  }
  await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
  // 写入错误只会体现在事务上；这里再等一次，确保有失败时能抛给调用方。
  await Promise.all(pending)
  // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
  return summaries
}

/**
 * 申请持久化存储：默认情况下浏览器在磁盘紧张时会清掉本站数据（对话就在 IndexedDB 里），
 * 表现为「用过一段时间后记录凭空消失」。授权后不会被自动回收；被拒绝也不影响正常使用。
 */
export const requestPersistentStorage = () => {
  void navigator.storage?.persist?.().catch(() => {})
}

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}
