import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion, useChatStore } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { RoundOutline } from './RoundOutline.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'
import {
  getAverageMeasurement,
  getRememberedHeight,
  rememberHeight,
  splitRounds,
} from './messageWindow.js'
import styles from './MessageList.module.css'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
/** 视口上方多渲染的轮数 */
const WINDOW_ABOVE = 15
/** 视口下方多渲染的轮数 */
const WINDOW_BELOW = 30
/** 首次打开只渲染最近这么多轮，挂载更快 */
const INITIAL_TAIL = 8
/** 窗口内可视轮次离边界小于这个值时重新取窗 */
const RECENTER_MARGIN = 3
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

/** 首次/切换会话时的尾窗 */
const tailRange = (count: number) =>
  count <= INITIAL_TAIL ? { start: 0, end: count } : { start: count - INITIAL_TAIL, end: count }

/** 二分：返回满足 offsets[i] <= y 的最大 i（offsets 长度 = 轮数 + 1，末项是总高） */
const indexAtOffset = (offsets: number[], y: number) => {
  let lo = 0
  let hi = offsets.length - 2
  if (hi < 0) {
    return 0
  }
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (offsets[mid] <= y) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return lo
}

/**
 * 消息列表。
 *
 * 长会话靠「上占位 + 渲染窗口 + 下占位」虚拟化：
 * 总高度恒等于整个会话的估算高度（轮数 × 每轮高度），
 * 未渲染的部分用上下两个空块撑住。这样
 * 1. 滚动条长度与位置始终代表整个会话，拖动不会因为加载而跳动；
 * 2. 拖动到任意位置都能按比例映射到对应轮次，不需要「一页一页加载」；
 * 3. 无需锚点补偿与加载锁，滚动位置天然就是内容位置。
 */
export const MessageList = ({
  session,
  streaming,
  footer,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
}) => {
  const isMobile = useIsMobile()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  /** 需要滚动过去的目标（搜索命中 / 索引跳转），range 更新后消费 */
  const targetRef = useRef<{ messageId: string; block: ScrollLogicalPosition } | null>(null)
  const frameRef = useRef<number | null>(null)

  // 派生数据缓存：流式时 messages 每帧新引用，这里只在会话结构变化时重算
  const messages = useMemo(() => getVisibleMessages(session), [session])
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }

  /**
   * 高度模型在「进入会话时」冻结一次，整个会话期间不再变。
   *
   * 之前每测到新高度就重算总高，导致挂载后 300ms 左右总高度突然大幅变化
   * （实测 500 轮会话从 383120px 塌到 187304px），scrollTop 同步塌同样距离，
   * 表现就是「突然白屏 + 自动滚到别处」。
   * 现在实测值只用于「下次打开」，本次会话内总高恒定，滚动位置不会被拽走。
   */
  const frozenHeightsRef = useRef<{ sessionId: string; heights: Map<string, number> }>({
    sessionId: '',
    heights: new Map(),
  })
  if (frozenHeightsRef.current.sessionId !== session.id) {
    const heights = new Map<string, number>()
    const average = getAverageMeasurement()
    for (const message of messages) {
      const height = getRememberedHeight(message.id) ?? average
      if (height !== undefined) {
        heights.set(message.id, height)
      }
    }
    frozenHeightsRef.current = { sessionId: session.id, heights }
  }

  const rounds = useMemo(
    () => {
      // session.id 只用于换会话时重算（高度快照已按会话重建）
      void session.id
      return splitRounds(messages, (id) => frozenHeightsRef.current.heights.get(id))
    },
    [messages, session.id]
  )

  // 每轮的起始偏移与总高度。只在轮次结构变化时重算：
  // 实测高度只用于「下次打开」，不参与当前会话的总高度，
  // 否则测量一更新总高就变，滚动条又会跳。
  const { offsets, totalHeight } = useMemo(() => {
    const offs = new Array<number>(rounds.length + 1)
    let acc = 0
    for (let i = 0; i < rounds.length; i++) {
      offs[i] = acc
      acc += rounds[i].height
    }
    offs[rounds.length] = acc
    return { offsets: offs, totalHeight: acc }
  }, [rounds])

  const [range, setRange] = useState(() => tailRange(rounds.length))
  const rangeRef = useRef(range)
  rangeRef.current = range

  // 会话切换或轮次结构变化时重置到尾窗
  const roundsKey = `${session.id}|${rounds.length}|${rounds[0]?.id ?? ''}`
  const roundsKeyRef = useRef<string | null>(null)
  if (roundsKeyRef.current !== roundsKey) {
    roundsKeyRef.current = roundsKey
    const tail = tailRange(rounds.length)
    if (tail.start !== range.start || tail.end !== range.end) {
      setRange(tail)
    }
  }

  const startMessage = rounds[range.start]?.start ?? 0
  // 切会话或消息变少时，本轮的 range 还是上一份数据的旧值（setRange 要到下一次渲染才生效），
  // 直接取 rounds[range.end - 1] 会拿到 undefined 并抛错。这里夹紧到当前轮数。
  const safeEnd = Math.min(range.end, rounds.length)
  const endRound = safeEnd > 0 ? rounds[safeEnd - 1] : undefined
  const endMessage = endRound ? endRound.end : -1
  const visibleMessages = useMemo(
    () =>
      range.start === 0 && safeEnd === rounds.length
        ? messages
        : messages.slice(startMessage, endMessage + 1),
    [messages, startMessage, endMessage, range.start, safeEnd, rounds.length]
  )

  const topSpacer = offsets[range.start] ?? 0
  const bottomSpacer = Math.max(0, totalHeight - (offsets[safeEnd] ?? totalHeight))

  const lastMessageId = messages.at(-1)?.id
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  /** 把窗口挪到以指定轮次为中心 */
  const centerRangeOn = useCallback(
    (roundIndex: number) => {
      const count = rounds.length
      const start = Math.max(0, roundIndex - WINDOW_ABOVE)
      const end = Math.min(count, roundIndex + WINDOW_BELOW + 1)
      return { start, end }
    },
    [rounds.length]
  )

  /** 找到消息所在的轮次下标 */
  const roundIndexOfMessage = useCallback(
    (messageId: string) => {
      for (let i = 0; i < rounds.length; i++) {
        const round = rounds[i]
        for (let m = round.start; m <= round.end; m++) {
          if (messages[m]?.id === messageId) {
            return i
          }
        }
      }
      return -1
    },
    [rounds, messages]
  )

  /** 轮次导航点击：把目标轮渲染出来，渲染后再滚动 */
  const revealById = useCallback(
    (messageId: string) => {
      const index = roundIndexOfMessage(messageId)
      if (index < 0) {
        return
      }
      targetRef.current = { messageId, block: 'center' }
      const next = centerRangeOn(index)
      setRange(next)
      stickyRef.current = false
      closeSearchPanel()
    },
    [roundIndexOfMessage, centerRangeOn]
  )

  // 搜索结果跳转：先让目标轮进入窗口，渲染完成后再滚动
  const pendingMessageId = useChatStore((state) => state.pendingMessageId)
  useEffect(() => {
    if (!pendingMessageId) {
      return
    }
    const index = roundIndexOfMessage(pendingMessageId)
    if (index < 0) {
      if (rounds.length > 0) {
        // 不在当前分支上，放弃定位，避免标记一直挂着
        useChatStore.setState({ pendingMessageId: null })
      }
      return
    }
    targetRef.current = { messageId: pendingMessageId, block: 'center' }
    stickyRef.current = false
    const next = centerRangeOn(index)
    setRange(next)
    useChatStore.setState({ pendingMessageId: null })
  }, [pendingMessageId, roundIndexOfMessage, centerRangeOn, rounds.length])

  // 目标轮渲染出来后滚过去
  useLayoutEffect(() => {
    const target = targetRef.current
    if (!target) {
      return
    }
    const node = contentRef.current?.querySelector(
      `[data-message-id="${CSS.escape(target.messageId)}"]`
    )
    if (!node) {
      return
    }
    targetRef.current = null
    node.scrollIntoView({ block: target.block })
    const el = scrollRef.current
    if (el) {
      scrollTopRef.current = el.scrollTop
    }
  }, [range, visibleMessages])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 记录已渲染消息的真实高度：只供「下次打开」使用，本会话内不重算高度模型。
  // 一旦在会话中途改总高度，scrollTop 会被同步拽走（表现为白屏 + 自动滚动）。
  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content) {
      return
    }
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const node = entry.target as HTMLElement
        const id = node.dataset.messageId
        if (id) {
          rememberHeight(id, entry.contentRect.height)
        }
      }
    })
    const nodes = content.querySelectorAll<HTMLElement>('[data-message-id]')
    nodes.forEach((node) => observer.observe(node))
    return () => {
      observer.disconnect()
    }
  }, [visibleMessages])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      return
    }
    stickyRef.current = true
    scrollToBottom()
  }, [session.id, lastMessageId, scrollToBottom])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 滚动：维护跟随状态 + 按视口位置重新取窗（按帧合并，滚动时不连续 setState）
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    // 桌面端 scrollRef 指向 .container，移动端指向 .scroll，两者都是可滚动元素本身
    const content = contentRef.current
    let scroller: HTMLElement | null = content?.parentElement ?? null
    while (scroller && scroller !== document.body) {
      const style = getComputedStyle(scroller)
      if (/auto|scroll/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight) {
        break
      }
      scroller = scroller.parentElement
    }
    const target = scroller && scroller !== document.body ? scroller : el

    const updateRange = () => {
      const current = rangeRef.current
      const count = rounds.length
      if (count === 0) {
        return
      }
      const topIndex = Math.min(count - 1, indexAtOffset(offsets, target.scrollTop))
      // 视口顶部仍在窗口中间区域就不动，避免每帧都 setState
      if (
        topIndex >= current.start + RECENTER_MARGIN &&
        topIndex <= current.end - 1 - RECENTER_MARGIN
      ) {
        return
      }
      const next = centerRangeOn(topIndex)
      if (next.start !== current.start || next.end !== current.end) {
        setRange(next)
      }
    }

    const onScroll = () => {
      const nearBottom = target.scrollHeight - target.scrollTop - target.clientHeight < STICKY_THRESHOLD
      if (nearBottom) {
        stickyRef.current = true
      } else if (target.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = target.scrollTop
      if (frameRef.current === null) {
        frameRef.current = requestAnimationFrame(() => {
          frameRef.current = null
          updateRange()
        })
      }
    }

    target.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      target.removeEventListener('scroll', onScroll)
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
    }
  }, [isMobile, scrollToBottom, rounds, offsets, centerRangeOn])

  const lastIndex = visibleMessages.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column}>
            {topSpacer > 0 ? <div style={{ height: topSpacer, flex: 'none' }} aria-hidden="true" /> : null}
            {visibleMessages.map((message, index) => {
              const isFirst = startMessage === 0 && index === 0
              const isLast = index === lastIndex || index === lastIndex - 1
              return message.role === 'user' ? (
                <UserMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  retryUploadId={uploadRetryId}
                  isFirst={isFirst}
                  isLast={isLast}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              ) : (
                <AssistantMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  isLast={isLast}
                  streaming={streaming && index === lastIndex && endMessage === messages.length - 1}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              )
            })}
            {bottomSpacer > 0 ? <div style={{ height: bottomSpacer, flex: 'none' }} aria-hidden="true" /> : null}
          </div>
        </div>
        {footer}
        <RoundOutline
          sessionId={session.id}
          messages={messages}
          onRevealRound={revealById}
        />
      </div>
    </ScrollToBottomContext.Provider>
  )
}
