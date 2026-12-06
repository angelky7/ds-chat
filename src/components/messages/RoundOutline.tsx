import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import type { Message, UserMessage } from '../../services/chat/types.js'
import { revealMessage } from '../../services/chat/store.js'
import styles from './RoundOutline.module.css'

/** 鼠标从短横线移到面板要跨过一点空隙，留个短暂的宽限期，避免刚展开就闪掉 */
const CLOSE_DELAY_MS = 140

/** 当前轮判定带：视口高度的 12% 到 42% 之间那条提问算「正在看」（见 measure） */
const ACTIVE_BAND_TOP = 0.12
const ACTIVE_BAND_BOTTOM = 0.42

/** 行高固定 30px、可视高度 300px，与 CSS 保持一致；窗口化按这两个数算位置 */
const ROW_HEIGHT = 30
const VIEWPORT_HEIGHT = 300
/** 可视区上下各多渲染这么多行，滚动时不会露白 */
const OVERSCAN = 8
/** .list 的 padding-top，行内容的起始偏移 */
const LIST_PADDING_TOP = 15

/** 摘要只取正文前这么多字符再压缩空白：整段跑正则在长会话里很贵 */
const SUMMARY_LIMIT = 240

const summarize = (message: UserMessage, attachmentLabel: string) => {
  // 历史数据可能缺 content / files，缺字段按空处理，不能抛错
  const content = typeof message.content === 'string' ? message.content : ''
  const head = content.length > SUMMARY_LIMIT ? content.slice(0, SUMMARY_LIMIT) : content
  const oneLine = head.replace(/\s+/g, ' ').trim()
  if (!oneLine) {
    return Array.isArray(message.files) && message.files.length > 0 ? attachmentLabel : '—'
  }
  return oneLine
}

/**
 * 对话内的轮次导航，一比一复刻 DeepSeek 官网的形态：
 * - 收起时右侧是一列 8×2 的短横线，当前轮是同一元素放大 1.5 倍并变蓝；
 * - 鼠标移上去整列展开，每行显示「摘要 + 短横线」，摘要单行省略，移开自动收起；
 * - 点击某一行跳到那一轮。
 * 展开时停到最新一轮；只在横屏显示（竖屏由移动端布局接管）。
 *
 * 尺寸取自官网实测：容器 240×300、圆角 16、右距 16；行 210×30、右对齐；
 * 摘要 13px/20px、右侧留 12px；短横线 8×2、圆角 4px。
 *
 * 长会话（几百到几千轮）下的三条约束，都是为了不让这个组件拖慢滚动与流式：
 * 1. 轮次数组按「签名」缓存：流式时 messages 每帧是新引用，但轮次本身没变，
 *    签名不变就不重新过滤、不重建观察器；
 * 2. 摘要延迟计算：收起态本来就 opacity:0，不展开就一行都不算；
 * 3. 只渲染可视区 ± OVERSCAN 行，外面用上下两个占位块撑出完整滚动高度。
 */
export const RoundOutline = ({
  sessionId,
  messages,
  totalRounds,
  onRevealRound,
}: {
  sessionId: string
  messages: Message[]
  /** 已知的总轮数（分页后可能大于 messages 里的轮数），缺省按 messages 计算 */
  totalRounds?: number
  /** 点击某轮时的跳转入口，缺省直接用 revealMessage */
  onRevealRound?: (messageId: string) => void
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const [hovered, setHovered] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const frameRef = useRef<number | null>(null)
  const open = hovered

  // 轮次签名：只有真的增删了提问才变，流式追加 token 时保持不变。
  // 这样下面三处依赖它的计算都不会每帧重跑。
  const signature = `${sessionId}|${messages.length}|${messages[0]?.id ?? ''}|${messages.at(-1)?.id ?? ''}`
  const roundsRef = useRef<UserMessage[]>([])
  const signatureRef = useRef<string | null>(null)
  if (signatureRef.current !== signature) {
    signatureRef.current = signature
    roundsRef.current = messages.filter((item): item is UserMessage => item.role === 'user')
  }
  const rounds = roundsRef.current
  const roundCount = totalRounds ?? rounds.length

  const cancelClose = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  const scheduleClose = () => {
    cancelClose()
    closeTimer.current = setTimeout(() => setHovered(false), CLOSE_DELAY_MS)
  }

  useEffect(
    () => () => {
      if (closeTimer.current !== null) {
        clearTimeout(closeTimer.current)
      }
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
      }
    },
    []
  )

  /* ---------- 窗口化 ---------- */

  const contentOffset = scrollTop - LIST_PADDING_TOP
  const firstVisible = Math.floor(contentOffset / ROW_HEIGHT)
  const visibleStart = Math.max(0, firstVisible - OVERSCAN)
  const visibleEnd = Math.min(
    rounds.length,
    Math.ceil((contentOffset + VIEWPORT_HEIGHT) / ROW_HEIGHT) + OVERSCAN
  )
  const topPad = visibleStart * ROW_HEIGHT
  const bottomPad = Math.max(0, (rounds.length - visibleEnd) * ROW_HEIGHT)

  const syncScrollTop = () => {
    const list = listRef.current
    if (list) {
      setScrollTop(list.scrollTop)
    }
  }

  // 滚动时按帧更新窗口起点，避免每个 scroll 事件都触发一次重渲染
  const onScroll = () => {
    if (frameRef.current !== null) {
      return
    }
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      syncScrollTop()
    })
  }

  // 初始与轮次增减时停到最新一轮
  useEffect(() => {
    const list = listRef.current
    if (!list) {
      return
    }
    list.scrollTop = list.scrollHeight
    setScrollTop(list.scrollTop)
  }, [rounds.length])

  // 当前轮变化时把它滚进可见区（官网行为：只滚到刚好可见）。
  // 窗口化后目标行可能没渲染，所以按索引算位置，不查 DOM。
  useEffect(() => {
    if (!activeId) {
      return
    }
    const list = listRef.current
    if (!list) {
      return
    }
    const index = rounds.findIndex((message) => message.id === activeId)
    if (index < 0) {
      return
    }
    const rowTop = LIST_PADDING_TOP + index * ROW_HEIGHT
    const rowBottom = rowTop + ROW_HEIGHT
    if (rowTop < list.scrollTop) {
      list.scrollTop = rowTop - LIST_PADDING_TOP
    } else if (rowBottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = rowBottom - list.clientHeight
    }
    syncScrollTop()
  }, [activeId, rounds])

  /* ---------- 当前轮判定 ---------- */

  /**
   * 分页后只有一小段消息在 DOM 里，观察器收不到未加载区间的事件，
   * 所以改成监听正文滚动容器的 scroll，按已渲染节点的位置判定：
   * - 已渲染的轮次：找第一条跨过「判定带」的提问；
   * - 全部未渲染（滚到窗口之外）：保留上一次结果，等分页把目标加载进来。
   * 回调按帧合并，滚动时不会连续 setState。
   */
  useEffect(() => {
    if (rounds.length === 0) {
      return
    }
    // 轮次 id 集合：判定时用它过滤掉 assistant 节点，避免把回答当成一轮
    const roundIdSet = new Set(rounds.map((round) => round.id))

    let scheduled = false
    const measure = () => {
      scheduled = false
      // 判定带按视口算：与原来的 rootMargin -12% / -58% 等价
      const bandTop = window.innerHeight * ACTIVE_BAND_TOP
      const bandBottom = window.innerHeight * ACTIVE_BAND_BOTTOM
      // 只查已渲染的节点，一次遍历搞定：分页后 DOM 里只有十几条，
      // 按 rounds（总轮数）逐个 querySelector 是 O(总轮数)/帧，长会话里会成为热点。
      // 只认用户消息的 id：assistant 的节点也在 DOM 里，但它们不是「轮」。
      const roundIds = roundIdSet
      const nodes = document.querySelectorAll('[data-message-id]')
      let picked: string | null = null
      let nearest: string | null = null
      let nearestDistance = Infinity
      for (const node of nodes) {
        const id = (node as HTMLElement).dataset.messageId
        if (!id || !roundIds.has(id)) {
          continue
        }
        const rect = node.getBoundingClientRect()
        if (!picked && rect.bottom >= bandTop && rect.top <= bandBottom) {
          picked = id
        }
        const distance = rect.bottom < bandTop ? bandTop - rect.bottom : rect.top - bandBottom
        if (distance < nearestDistance) {
          nearestDistance = distance
          nearest = id
        }
      }
      if (picked) {
        setActiveId(picked)
      } else if (nearest) {
        // 没有轮次落在判定带里：取离得最近的那条，避免高亮卡在很久以前的位置
        setActiveId(nearest)
      }
    }
    const onScroll = () => {
      if (scheduled) {
        return
      }
      scheduled = true
      requestAnimationFrame(measure)
    }

    // 用捕获阶段监听：滚动事件不冒泡，但会被 document 捕获，
    // 这样不管正文用哪个元素当滚动容器都能收到，不依赖具体 DOM 结构。
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    // 首次挂载也要定一次位，否则要等用户滚动才有高亮
    measure()
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true })
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
    }
    // 依赖签名：轮次结构变化时重建；流式追加 token 时不重建
  }, [signature]) // eslint-disable-line react-hooks/exhaustive-deps

  // 摘要只在展开时算，且只算窗口内那几行
  const summaries = useMemo(() => {
    const map = new Map<string, string>()
    if (!open) {
      return map
    }
    const attachmentLabel = t('roundOutlineAttachment')
    for (let i = visibleStart; i < visibleEnd; i++) {
      const message = rounds[i]
      if (message) {
        map.set(message.id, summarize(message, attachmentLabel))
      }
    }
    return map
  }, [open, rounds, visibleStart, visibleEnd, t])

  if (isMobile || roundCount < 2) {
    return null
  }

  const reveal = (messageId: string) => {
    if (onRevealRound) {
      onRevealRound(messageId)
    } else {
      revealMessage(sessionId, messageId)
    }
    setActiveId(messageId)
  }

  return (
    <div
      className={clsx(styles.root, open && styles.expanded)}
      data-round-outline={open ? 'expanded' : 'collapsed'}
      role="navigation"
      aria-label={t('roundOutline')}
      onMouseLeave={scheduleClose}
      // 键盘用户无法「悬停」：Tab 进列表时展开，焦点离开后收起
      onFocus={() => {
        cancelClose()
        setHovered(true)
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setHovered(false)
        }
      }}
    >
      <div className={styles.list} ref={listRef} data-round-outline-list onScroll={onScroll}>
        <div style={{ height: topPad }} aria-hidden="true" />
        {rounds.slice(visibleStart, visibleEnd).map((message) => {
          const active = activeId === message.id
          return (
            <button
              key={message.id}
              type="button"
              className={clsx(styles.row, active && styles.active)}
              data-round-outline-item
              data-round-outline-id={message.id}
              title={(typeof message.content === 'string' ? message.content : '').trim() || summaries.get(message.id)}
              aria-current={active ? 'true' : undefined}
              onClick={() => reveal(message.id)}
            >
              <span className={styles.label}>{summaries.get(message.id)}</span>
              <span
                className={styles.marker}
                // 收起态只有这一条窄带算命中区：鼠标碰到短横线才展开，
                // 停在正文或容器空白处不会误触发。
                onMouseEnter={() => {
                  cancelClose()
                  setHovered(true)
                }}
              >
                <span className={styles.tick} data-round-outline-tick />
              </span>
            </button>
          )
        })}
        <div style={{ height: bottomPad }} aria-hidden="true" />
      </div>
    </div>
  )
}
