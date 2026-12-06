import * as db from '../db.js'
import type { Session } from '../types.js'
import { BackupError, BackupCancelledError, fail } from './errors.js'
import type { SessionIndexEntry } from './format.js'
import type { ProgressHandlers } from './backupProgress.js'
import { INDEX_PATH, MANIFEST_PATH, USER_PATH, parseSessionPath, sessionFilesDir } from './paths.js'
import { checkManifest, readSessionFile, readSessionIndex } from './schema.js'
import { toLocalSession } from './toLocal.js'
import {
  ArchiveError,
  isZipFile,
  readArchive,
  readEntry,
  readEntryBytes,
  skipEntry,
  type ArchiveEntry,
  type ArchiveReadMode,
} from './zipReader.js'

/** 从原件字节补充图片 MIME；无法识别时为空字符串，图片身份仍由归档的 is_image 决定。 */
const imageType = (bytes: Uint8Array): string => {
  const startsWith = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte)
  const header = new TextDecoder('ascii').decode(bytes.subarray(0, 12))
  if (startsWith(0xff, 0xd8, 0xff)) {
    return 'image/jpeg'
  }
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return 'image/png'
  }
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) {
    return 'image/gif'
  }
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') {
    return 'image/webp'
  }
  if (startsWith(0x42, 0x4d)) {
    return 'image/bmp'
  }
  if (startsWith(0x49, 0x49, 0x2a, 0) || startsWith(0x4d, 0x4d, 0, 0x2a)) {
    return 'image/tiff'
  }
  if (header.slice(4, 8) === 'ftyp' && ['avif', 'avis'].includes(header.slice(8, 12))) {
    return 'image/avif'
  }
  return ''
}

/**
 * 部分系统压缩工具会在归档前面插入元数据条目或把 user.json 排到最前；
 * 这些条目不属于会话数据，允许出现在 manifest 之前，避免手机端选到的文件被误判。
 */
const isPreamble = (path: string) =>
  path === USER_PATH || path.startsWith('__MACOSX/') || path === '.DS_Store' || path === 'Thumbs.db'

const readJson = async (entry: ArchiveEntry): Promise<unknown> => {
  // 直接从字节解码：图片走原始字节，JSON 也不需要中途包一层 Blob。
  const text = new TextDecoder().decode(await readEntryBytes(entry))
  try {
    return JSON.parse(text)
  } catch {
    return fail('backupInvalidJson')
  }
}

/**
 * 检查 ZIP 格式、首个 manifest 条目及格式版本。
 * 校验失败时保留正在生成的回答和现有暂存数据。
 */
export const checkArchiveFormat = async (file: File): Promise<void> => {
  if (!(await isZipFile(file))) {
    fail('backupUnrecognized')
  }
  try {
    for await (const entry of readArchive(file)) {
      if (isPreamble(entry.path)) {
        await skipEntry(entry)
        continue
      }
      if (entry.path !== MANIFEST_PATH) {
        fail('backupUnrecognized')
      }
      checkManifest(await readJson(entry))
      return
    }
  } catch (error) {
    throw error instanceof ArchiveError ? new BackupError('backupIncomplete') : error
  }
  fail('backupUnrecognized')
}

/**
 * 流式导入：manifest → user（不导入）→ 全部会话 JSON → index → 全部图片。
 * 也支持会话与图片交错排列、index 位于末尾的条目顺序。
 * 会话读完立即暂存，只保留图片路径映射；图片全部读完后逐会话回填 MIME，不改变图片身份。
 * 写入导入暂存存储；调用方负责先清空暂存，成功后替换正式数据，失败时清理暂存。
 *
 * `progress` 只用于界面展示与取消：回调在解压过程中按字节数上报，
 * 取消只在条目边界生效，因此不会留下写了一半的会话；暂存由外层清理。
 */
export const importArchive = async (
  file: File,
  progress: ProgressHandlers = {},
  mode: ArchiveReadMode = 'fast'
): Promise<void> => {
  const fast = mode === 'fast'
  if (!(await isZipFile(file))) {
    fail('backupUnrecognized')
  }
  const imported = new Set<string>()
  const images = new Map<string, string>()
  /** 已保存的原件：文件 ID → MIME。同一图片出现在多个会话目录时只保存一次。 */
  const stored = new Map<string, string>()
  let manifest = false
  let index: SessionIndexEntry[] | undefined
  let currentSessionId: string | undefined

  // 分批写入暂存：逐条/逐张开事务在手机上开销很大。
  const pendingSessions: Session[] = []
  const pendingRaw: { id: string; bytes: Uint8Array; mimeType: string }[] = []
  const pendingBlob: db.StoredFile[] = []
  let pendingFileBytes = 0
  const flushSessions = async () => {
    if (pendingSessions.length) {
      await db.addStagingSessions(pendingSessions.splice(0))
    }
  }
  const flushFiles = async () => {
    if (fast) {
      if (pendingRaw.length) {
        await db.saveStagingFilesRaw(pendingRaw.splice(0))
      }
    } else if (pendingBlob.length) {
      await db.saveStagingFiles(pendingBlob.splice(0))
    }
    pendingFileBytes = 0
  }

  const saveImage = async (entry: ArchiveEntry, id: string) => {
    if (stored.has(id)) {
      await skipEntry(entry)
      return
    }
    if (fast) {
      const bytes = await readEntryBytes(entry)
      const type = imageType(bytes.subarray(0, 16))
      // 直接保存原始字节：MIME 与图片身份在写入时已确定，不再回填会话 JSON。
      pendingRaw.push({ id, bytes, mimeType: type })
      pendingFileBytes += bytes.byteLength
      stored.set(id, type)
    } else {
      // 旧路径保持原样：Blob 往返，收尾时由 updateStagingFileTypes 回填会话里的 MIME。
      const data = await readEntry(entry)
      const type = imageType(new Uint8Array(await data.slice(0, 16).arrayBuffer()))
      pendingBlob.push({ id, blob: new Blob([data], { type }) })
      pendingFileBytes += data.size
      stored.set(id, type)
    }
    if (pendingRaw.length + pendingBlob.length >= 20 || pendingFileBytes >= 8 * 1024 * 1024) {
      await flushFiles()
    }
  }

  const checkCancelled = () => {
    if (progress.shouldCancel?.()) {
      throw new BackupCancelledError()
    }
  }

  progress.onStage?.('reading')
  try {
    for await (const entry of readArchive(
      file,
      (loaded, total) => {
        progress.onProgress?.(loaded, total, 'bytes')
      },
      mode
    )) {
      // 只在条目边界收手：当前条目已完整读完，暂存里不会留下半条会话。
      checkCancelled()
      const { path } = entry
      const sessionId = parseSessionPath(path)
      if (!manifest && isPreamble(path)) {
        await skipEntry(entry)
      } else if (!manifest) {
        if (path !== MANIFEST_PATH) {
          fail('backupUnrecognized')
        }
        checkManifest(await readJson(entry))
        manifest = true
      } else if (path === USER_PATH && !index && imported.size === 0) {
        // 账号信息（已脱敏）不导入；文件可能缺失。
        await skipEntry(entry)
      } else if (sessionId !== null && !index) {
        const local = toLocalSession(readSessionFile(await readJson(entry)))
        if (local.session.id !== sessionId || imported.has(sessionId)) {
          fail('backupIncomplete')
        }
        imported.add(sessionId)
        currentSessionId = sessionId
        for (const [imagePath, id] of local.images) {
          images.set(imagePath, id)
        }
        pendingSessions.push(local.session)
        if (pendingSessions.length >= 25) {
          await flushSessions()
        }
      } else if (path === INDEX_PATH && !index) {
        index = readSessionIndex(await readJson(entry))
      } else if (
        index
          ? imported.has(/^chat_sessions\/([^/]+)_files\//.exec(path)?.[1] ?? '')
          : currentSessionId && path.startsWith(sessionFilesDir(currentSessionId))
      ) {
        // 没有被引用的条目不保存，引用了但缺失的图片只展示文件名。
        const id = images.get(path)
        await (id === undefined ? skipEntry(entry) : saveImage(entry, id))
      } else {
        fail('backupIncomplete')
      }
    }
  } catch (error) {
    throw error instanceof ArchiveError ? new BackupError('backupIncomplete') : error
  }
  if (!manifest) {
    fail('backupUnrecognized')
  }
  // index 只列出成功写出的会话，与会话文件一一对应。
  const listed = new Set(index?.map((entry) => entry.id))
  if (
    !index ||
    listed.size !== index.length ||
    listed.size !== imported.size ||
    [...imported].some((id) => !listed.has(id))
  ) {
    fail('backupIncomplete')
  }
  checkCancelled()
  await flushSessions()
  await flushFiles()
  // 随后的一整库替换属于写入阶段，进度条切成不确定态。
  progress.onStage?.('writing')
  if (!fast) {
    // 旧路径：图片 MIME 回填进会话 JSON。
    // 新路径在写入原件时已确定 MIME，消费方以 blob.type 优先，无需这一遍遍历。
    await db.updateStagingFileTypes(stored)
  }
}
