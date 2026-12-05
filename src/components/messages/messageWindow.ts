/**
 * 长会话渲染窗口：决定「当前挂载哪一段轮次」，并给出未测量高度的估算。
 *
 * 设计要点（对应任务书 B 段）：
 * - 按「轮」切分，不按 message 切：一条提问 + 其后的回答算一轮，不能把问答劈开；
 * - 同时受两个上限约束：最多 MAX_ROUNDS 轮、总估算高度不超过 MAX_HEIGHT，
 *   取更小的那个 —— 一条长回答可能几千 px，只按轮数会撑爆；
 * - 锚点补偿由调用方负责（插入前后 scrollHeight 差），这里只描述窗口。
 *
 * 这里不持有 React 状态，纯函数便于测试与复用。
 */

/**
 * 一条消息未测量时的估算高度。
 * 实测（2000 轮、每条约 700 字含列表/表格/代码块）平均 386px、最长 678px。
 * 取实测均值：估太小会让首次打开的窗口过大（超出高度上限、反而变慢），
 * 估太大则渲染不足；386 与实际一致，渲染后会由 rememberHeight 校正。
 */
export const ESTIMATED_MESSAGE_HEIGHT = 386

/** 默认只渲染最近这么多轮 */
export const DEFAULT_MAX_ROUNDS = 50

/** 估算总高度上限：约 6 屏（1440×900 视口约 900px）。只用于「初始窗口」的尺寸。 */
export const MAX_WINDOW_HEIGHT = 900 * 6

/**
 * 上翻加载后的高度上限。
 * 必须明显大于 MAX_WINDOW_HEIGHT，否则初始窗口一装满就再也扩不动
 * （实测：6 轮已占 4632px，再扩一页 772px 就超 5400px，导致历史永远加载不出来）。
 * 这里给到约 30 屏，配合下方的卸载阈值，让用户能连续上翻若干页。
 */
export const MAX_LOADED_HEIGHT = MAX_WINDOW_HEIGHT * 5

/** 单条实测高度的缓存上限：只记住最近测量过的这么多条，避免长会话里无限增长 */
const MEASURE_CACHE_LIMIT = 4000
/** 持久化的条数上限：localStorage 不能塞太多 */
const MEASURE_PERSIST_LIMIT = 3000
const MEASURE_STORAGE_KEY = 'chat-demo:message-heights'

/** 实测高度缓存：渲染过的消息把真实高度写回来，下次算窗口更准 */
const measuredHeights = new Map<string, number>()
/** 已测量高度的累加与计数，用来算平均值 */
let measuredSum = 0
let measuredCount = 0
let loaded = false
let saveTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 从 localStorage 恢复历史测量值。
 * 会话第一次打开时若已有真实高度，总高度就不会用估算值，
 * 既不会有「首开长度偏差」，也不会因此产生跳动。
 */
const ensureLoaded = () => {
  if (loaded) {
    return
  }
  loaded = true
  try {
    const raw = localStorage.getItem(MEASURE_STORAGE_KEY)
    if (!raw) {
      return
    }
    const entries = JSON.parse(raw) as [string, number][]
    if (!Array.isArray(entries)) {
      return
    }
    for (const entry of entries) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && Number.isFinite(entry[1])) {
        measuredHeights.set(entry[0], entry[1])
        measuredSum += entry[1]
        measuredCount += 1
      }
    }
  } catch {
    // 存储不可用或内容损坏时按空缓存处理，不影响功能
  }
}

/** 攒一段时间再落盘，避免流式时频繁写 */
const scheduleSave = () => {
  if (typeof localStorage === 'undefined' || saveTimer !== null) {
    return
  }
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      const entries = [...measuredHeights.entries()].slice(-MEASURE_PERSIST_LIMIT)
      localStorage.setItem(MEASURE_STORAGE_KEY, JSON.stringify(entries))
    } catch {
      // 配额不足等情况下放弃持久化，下次仍按估算处理
    }
  }, 2000)
}

export const rememberHeight = (messageId: string, height: number) => {
  if (!Number.isFinite(height) || height <= 0) {
    return
  }
  ensureLoaded()
  const previous = measuredHeights.get(messageId)
  if (previous !== undefined) {
    if (previous === height) {
      return
    }
    // 更新已有测量：先扣掉旧值再加新值，保持平均准确
    measuredSum += height - previous
  } else {
    measuredSum += height
    measuredCount += 1
  }
  measuredHeights.set(messageId, height)
  if (measuredHeights.size > MEASURE_CACHE_LIMIT) {
    // 超限时丢掉最早的一半，够用且不用维护 LRU
    const keys = measuredHeights.keys()
    for (let i = 0; i < MEASURE_CACHE_LIMIT / 2; i++) {
      const next = keys.next()
      if (next.done) {
        break
      }
      const evicted = measuredHeights.get(next.value)
      if (evicted !== undefined) {
        measuredSum -= evicted
        measuredCount -= 1
      }
      measuredHeights.delete(next.value)
    }
  }
  scheduleSave()
}

export const getRememberedHeight = (messageId: string) => {
  ensureLoaded()
  return measuredHeights.get(messageId)
}

/** 已测量消息的平均高度：用来给「还没测量过」的消息做估算，比固定常数准得多 */
export const getAverageMeasurement = () => (measuredCount > 0 ? measuredSum / measuredCount : undefined)

export const clearMeasuredHeights = () => {
  measuredHeights.clear()
  measuredSum = 0
  measuredCount = 0
  loaded = true
  try {
    localStorage.removeItem(MEASURE_STORAGE_KEY)
  } catch {
    // 存储不可用时忽略
  }
}

/** 一「轮」：一条提问及其后续回答（含分支选择后的可见回答） */
export type Round = {
  /** 提问消息 id，作为这一轮的稳定标识 */
  id: string
  /** 这一轮包含的消息在 messages 数组里的起止下标（含两端） */
  start: number
  end: number
  /** 估算高度（已测得的用实测值，未测量的用估算） */
  height: number
}

/** 把线性消息列表按「提问开头」切成轮；第一条之前若有孤立回答，并入第一轮 */
export const splitRounds = (
  messages: { id: string; role: string }[],
  measure?: (messageId: string) => number | undefined
): Round[] => {
  const rounds: Round[] = []
  let current: Round | null = null
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    const height = measure?.(message.id) ?? ESTIMATED_MESSAGE_HEIGHT
    if (message.role === 'user' || current === null) {
      if (current) {
        rounds.push(current)
      }
      current = { id: message.id, start: index, end: index, height }
    } else {
      current.end = index
      current.height += height
    }
  }
  if (current) {
    rounds.push(current)
  }
  return rounds
}

/**
 * 从末尾往前挑轮次，直到触到任一上限。
 * 返回窗口在 rounds 数组里的起止下标（左闭右开）。
 */
export const pickTailWindow = (
  rounds: Round[],
  options: { maxRounds?: number; maxHeight?: number } = {}
): { start: number; end: number } => {
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS
  const maxHeight = options.maxHeight ?? MAX_WINDOW_HEIGHT
  let start = rounds.length
  let height = 0
  while (start > 0) {
    const round = rounds[start - 1]
    const nextCount = rounds.length - start + 1
    const nextHeight = height + round.height
    // 至少保留一轮，否则空会话会算出空窗口
    if (nextCount > maxRounds || (nextHeight > maxHeight && nextCount > 1)) {
      break
    }
    start -= 1
    height = nextHeight
  }
  return { start, end: rounds.length }
}

/**
 * 把窗口向上扩一页：从当前 start 再往前取同样多的轮次。
 * 上限给到 MAX_LOADED_HEIGHT（约 30 屏）。到顶后由调用方配合 trimWindowBottom 卸载底部，
 * 这样用户能一路滚到最早一轮，而不是被高度上限卡死在半路。
 */
export const expandWindowUp = (
  rounds: Round[],
  current: { start: number; end: number },
  options: { pageRounds?: number; maxHeight?: number } = {}
): { start: number; end: number } => {
  const pageRounds = options.pageRounds ?? Math.max(1, current.end - current.start)
  const maxHeight = options.maxHeight ?? MAX_LOADED_HEIGHT
  const targetStart = Math.max(0, current.start - pageRounds)
  let start = current.start
  let height = rounds.slice(current.start, current.end).reduce((sum, r) => sum + r.height, 0)
  while (start > targetStart) {
    const round = rounds[start - 1]
    if (height + round.height > maxHeight) {
      break
    }
    start -= 1
    height += round.height
  }
  return { start, end: current.end }
}

/**
 * 按「视口当前看到哪几轮」重新算一个窗口。
 *
 * 这是上翻加载的正确做法。之前用 expandWindowUp 往里叠加，会出现死区：
 * 窗口长到接近高度上限时，往上加一页会超限、又没超到需要卸载，
 * 于是既不加载也不卸载，用户就卡在半路（实测停在 34 轮）。
 *
 * 这里先按「视口上方留 pageRounds、下方留 keepBelow」算出目标范围，
 * 再按高度上限**先从底部裁、再从顶部裁**：
 * 用户往上翻时底部是最先远离视口的部分，裁掉它不影响阅读位置。
 */
export const windowAroundViewport = (
  rounds: Round[],
  topIndex: number,
  bottomIndex: number,
  options: { pageRounds?: number; keepBelow?: number; maxHeight?: number } = {}
): { start: number; end: number } => {
  const pageRounds = options.pageRounds ?? 20
  const keepBelow = options.keepBelow ?? 20
  const maxHeight = options.maxHeight ?? MAX_LOADED_HEIGHT
  let start = Math.max(0, topIndex - pageRounds)
  let end = Math.min(rounds.length, Math.max(bottomIndex + 1, topIndex + 1) + keepBelow)
  let height = rounds.slice(start, end).reduce((sum, r) => sum + r.height, 0)
  // 先从底部裁：底部是最早离开视口的部分
  while (height > maxHeight && end - 1 > bottomIndex) {
    end -= 1
    height -= rounds[end].height
  }
  // 还不够就从顶部裁，但绝不裁掉视口顶部那一轮
  while (height > maxHeight && start < topIndex) {
    height -= rounds[start].height
    start += 1
  }
  return { start, end }
}

/**
 * 把窗口扩到包含指定轮次（用于搜索跳转、分支切换、索引点击）。
 * 目标在当前窗口内时原样返回，调用方据此判断是否需要滚动。
 */
export const expandWindowTo = (
  rounds: Round[],
  current: { start: number; end: number },
  targetId: string,
  options: { padding?: number; maxHeight?: number } = {}
): { start: number; end: number; found: boolean } => {
  const index = rounds.findIndex((round) => round.id === targetId)
  if (index < 0) {
    return { ...current, found: false }
  }
  if (index >= current.start && index < current.end) {
    return { ...current, found: true }
  }
  const padding = options.padding ?? 4
  const maxHeight = options.maxHeight ?? MAX_LOADED_HEIGHT
  let start = Math.min(current.start, Math.max(0, index - padding))
  let end = Math.max(current.end, Math.min(rounds.length, index + padding + 1))
  // 目标在上方时优先保证目标及其下方内容在窗口里，向下再补一点
  if (index < current.start) {
    start = Math.max(0, index - padding)
    end = Math.min(rounds.length, current.end)
  }
  // 高度超限时先收缩远离目标的一侧
  let height = rounds.slice(start, end).reduce((sum, r) => sum + r.height, 0)
  while (height > maxHeight && end - start > 1) {
    if (index - start >= end - index - 1) {
      height -= rounds[start].height
      start += 1
    } else {
      end -= 1
      height -= rounds[end].height
    }
  }
  return { start, end, found: true }
}

/**
 * 窗口滑出过多时收缩：只保留视口附近这么多轮，避免「只追加不卸载」翻到后面又卡回去。
 * 返回新窗口；调用方负责在收缩前记录锚点。
 */
export const shrinkWindow = (
  rounds: Round[],
  current: { start: number; end: number },
  anchorIndex: number,
  options: { keepBefore?: number; keepAfter?: number; maxHeight?: number } = {}
): { start: number; end: number } => {
  const keepBefore = options.keepBefore ?? 50
  const keepAfter = options.keepAfter ?? 50
  const maxHeight = options.maxHeight ?? MAX_WINDOW_HEIGHT
  const targetStart = Math.max(0, Math.min(anchorIndex - keepBefore, current.start))
  let start = Math.max(current.start, targetStart)
  let end = Math.min(rounds.length, Math.max(anchorIndex + keepAfter, current.end))
  let height = rounds.slice(start, end).reduce((sum, r) => sum + r.height, 0)
  while (height > maxHeight && end - start > 1) {
    if (anchorIndex - start > end - anchorIndex - 1) {
      height -= rounds[start].height
      start += 1
    } else {
      end -= 1
      height -= rounds[end].height
    }
  }
  return { start, end }
}
