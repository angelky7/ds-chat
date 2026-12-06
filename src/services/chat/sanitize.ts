import type { AssistantMessage, Session } from './types.js'

/**
 * 读取历史数据时补齐缺失字段。
 *
 * 早期版本存下来的会话可能没有 `content` / `files` / `blocks`，或者文本块缺 `text`。
 * 这些数据直接进渲染就会抛 `Cannot read properties of undefined`，整棵树被卸载，
 * 表现为白屏（加了错误边界之后是兜底页）。
 * 这里在「从 IndexedDB 读出来」时统一补齐，代价只有一次浅拷贝。
 */
const sanitizeBlocks = (blocks: unknown): AssistantMessage['blocks'] => {
  if (!Array.isArray(blocks)) {
    return []
  }
  return blocks.map((block) => {
    if (!block || typeof block !== 'object') {
      return { type: 'text', text: '' }
    }
    const record = block as Record<string, unknown>
    if (record.type === 'text') {
      return (typeof record.text === 'string' ? record : { ...record, text: '' }) as never
    }
    if (record.type === 'thinking') {
      return (typeof record.thinking === 'string' ? record : { ...record, thinking: '' }) as never
    }
    return record as never
  })
}

export const sanitizeSession = (session: Session): Session => {
  if (!session || !Array.isArray(session.messages)) {
    return session
  }
  let changed = false
  const messages = session.messages.map((message) => {
    if (!message || typeof message !== 'object') {
      return message
    }
    if (message.role === 'assistant') {
      const blocks = message.blocks
      const needsFix =
        !Array.isArray(blocks) ||
        blocks.some(
          (block) =>
            block &&
            typeof block === 'object' &&
            ((block.type === 'text' && typeof (block as { text?: unknown }).text !== 'string') ||
              (block.type === 'thinking' &&
                typeof (block as { thinking?: unknown }).thinking !== 'string'))
        )
      if (!needsFix) {
        return message
      }
      changed = true
      return { ...message, blocks: sanitizeBlocks(blocks) }
    }
    const missingContent = typeof message.content !== 'string'
    const missingFiles = !Array.isArray(message.files)
    if (!missingContent && !missingFiles) {
      return message
    }
    changed = true
    return {
      ...message,
      content: missingContent ? '' : message.content,
      files: missingFiles ? [] : message.files,
    }
  })
  return changed ? { ...session, messages } : session
}
