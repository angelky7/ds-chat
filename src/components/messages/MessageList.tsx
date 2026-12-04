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
  expandWindowTo,
  getRememberedHeight,
  pickTailWindow,
  rememberHeight,
  splitRounds,
  windowAroundViewport,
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
/** 距顶部小于该值时预取上一页：不要等滑到顶才加载，否则会「停住 → 跳一下」 */
const PREFETCH_SCREENS = 1.5
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }
/** scrollend 不支持时的兜底防抖：惯性滚动期间不连续加载多页 */
const LOAD_SETTLE_MS = 120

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
  /** 插入历史前的锚点：记「视口顶部那条轮次」的 id 与它的屏幕位置，插入后按它校正 */
  const anchorRef = useRef<{ id: string; top: number } | null>(null)
  /** 加载锁：同时只允许一页在飞；settle 后才允许下一页 */
  const loadingRef = useRef(false)
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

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

  const rounds = useMemo(
    () => splitRounds(messages, getRememberedHeight),
    [messages]
  )
  const [windowRange, setWindowRange] = useState(() => pickTailWindow(rounds))
  // 滚动监听器只绑一次，需要时从 ref 读最新的轮次与窗口
  const roundsRef = useRef(rounds)
  roundsRef.current = rounds
  const windowRangeRef = useRef(windowRange)
  windowRangeRef.current = windowRange
  // 会话切换或轮次结构变化时重置到「最近 N 轮」
  const roundsKey = `${session.id}|${rounds.length}|${rounds[0]?.id ?? ''}`
  const roundsKeyRef = useRef<string | null>(null)
  if (roundsKeyRef.current !== roundsKey) {
    roundsKeyRef.current = roundsKey
    const tail = pickTailWindow(rounds)
    if (tail.start !== windowRange.start || tail.end !== windowRange.end) {
      setWindowRange(tail)
    }
  }

  const startIndex = rounds[windowRange.start]?.start ?? 0
  const endIndex = rounds[windowRange.end - 1]?.end ?? messages.length - 1
  const visibleMessages = useMemo(
    () => (windowRange.start === 0 && windowRange.end === rounds.length
      ? messages
      : messages.slice(startIndex, endIndex + 1)),
    [messages, startIndex, endIndex, windowRange.start, windowRange.end, rounds.length]
  )

  const lastMessageId = messages.at(-1)?.id
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  /**
   * 统一跳转入口：目标不在窗口内先扩窗，渲染完成后再滚动。
   * 搜索命中、分支切换、轮次索引三处都走这里，避免虚拟化后 querySelector 找不到节点。
   */
  const ensureLoaded = useCallback(
    (messageId: string) => {
      const targetRound = rounds.find((round) =>
        messages.slice(round.start, round.end + 1).some((message) => message.id === messageId)
      )
      if (!targetRound) {
        return
      }
      const next = expandWindowTo(rounds, windowRange, targetRound.id)
      if (next.start !== windowRange.start || next.end !== windowRange.end) {
        // 跳转场景不做锚点补偿：随后会 scrollIntoView 到目标，
        // 两者同时介入会互相拉扯，导致落点不稳。
        anchorRef.current = null
        setWindowRange({ start: next.start, end: next.end })
      }
    },
    [rounds, messages, windowRange]
  )

  const revealById = useCallback(
    (messageId: string) => {
      ensureLoaded(messageId)
      useChatStore.setState({ pendingMessageId: messageId })
    },
    [ensureLoaded]
  )

  // 搜索结果跳转：等目标消息渲染出来后滚动到它，然后清掉标记
  const pendingMessageId = useChatStore((state) => state.pendingMessageId)
  useEffect(() => {
    if (!pendingMessageId) {
      return
    }
    // 先确保目标在窗口内；扩窗后本轮渲染完成会再进一次这个 effect
    ensureLoaded(pendingMessageId)
    const node = contentRef.current?.querySelector(`[data-message-id="${pendingMessageId}"]`)
    if (node) {
      node.scrollIntoView({ block: 'center' })
      stickyRef.current = false
      useChatStore.setState({ pendingMessageId: null })
    } else if (windowRange.end === rounds.length && visibleMessages.length > 0) {
      // 已扩到最新一页仍找不到（不在当前分支上），放弃定位，避免标记一直挂着
      useChatStore.setState({ pendingMessageId: null })
    }
  }, [pendingMessageId, ensureLoaded, windowRange.end, rounds.length, visibleMessages.length])

  // 插入历史后的锚点补偿：按「视口顶部那条轮次」的屏幕位置校正 scrollTop。
  // 不用 scrollHeight 差值，因为窗口化会同时「上面插入、下面卸载」，
  // 差值可能是负数，按它算会让视口跳错位置。
  useLayoutEffect(() => {
    const anchor = anchorRef.current
    const el = scrollRef.current
    if (!anchor || !el) {
      return
    }
    anchorRef.current = null
    const node = document.querySelector(`[data-message-id="${anchor.id}"]`)
    if (!node) {
      return
    }
    const delta = node.getBoundingClientRect().top - anchor.top
    if (delta !== 0) {
      el.scrollTop += delta
      scrollTopRef.current = el.scrollTop
    }
  }, [windowRange])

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

  // 记录已渲染消息的真实高度：下次算窗口时用它替代估算值，
  // 避免估算偏差让窗口过小（渲染不足）或过大（超出高度上限）。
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
    return () => observer.disconnect()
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

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  // 注意：这个 effect 只绑定一次（只依赖 isMobile / 会话切换），
  // 窗口与轮次通过 ref 读取最新值。之前把 windowRange 放进依赖里，
  // 每加载一页就重跑 effect，cleanup 清掉 settle 定时器，
  // 导致 loadingRef 永远停在 true —— 表现就是「加载一页后彻底不再加载」。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    // 桌面端 scrollRef 指向 .container（不滚动），真正的滚动元素是内容节点的父级 .scroll；
    // 移动端两者是同一个。这里统一取「内容节点的可滚动父级」，避免预取逻辑挂在不滚动的元素上。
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

    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }

    const tryLoadOlder = (): boolean => {
      const range = windowRangeRef.current
      const roundList = roundsRef.current
      if (!range || range.start <= 0 || loadingRef.current) {
        return false
      }
      // 先按 DOM 量出「视口现在看到哪几轮」
      const viewportTop = target.getBoundingClientRect().top
      const viewportBottom = viewportTop + target.clientHeight
      let topIndex = -1
      let bottomIndex = -1
      for (let i = range.start; i < range.end; i++) {
        const node = document.querySelector(`[data-message-id="${roundList[i]?.id}"]`)
        if (!node) {
          continue
        }
        const rect = node.getBoundingClientRect()
        if (topIndex < 0 && rect.bottom > viewportTop) {
          topIndex = i
        }
        if (rect.top < viewportBottom) {
          bottomIndex = i
        }
      }
      if (topIndex < 0) {
        return false
      }
      // 以视口为基准重算窗口：上方补一页、下方留一段，其余按高度上限从底部开始裁。
      const next = windowAroundViewport(roundList, topIndex, bottomIndex)
      if (next.start >= range.start) {
        return false
      }
      const anchorRound = roundList[range.start]
      const anchorNode = anchorRound
        ? document.querySelector(`[data-message-id="${anchorRound.id}"]`)
        : null
      if (anchorNode) {
        anchorRef.current = {
          id: anchorRound.id,
          top: anchorNode.getBoundingClientRect().top,
        }
      }
      loadingRef.current = true
      windowRangeRef.current = { start: next.start, end: next.end }
      setWindowRange({ start: next.start, end: next.end })
      return true
    }

    const onScroll = () => {
      const nearBottom = target.scrollHeight - target.scrollTop - target.clientHeight < STICKY_THRESHOLD
      // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
      if (nearBottom) {
        stickyRef.current = true
      } else if (target.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = target.scrollTop

      // 距顶不足 PREFETCH_SCREENS 屏时预取上一页。
      // settle 之前不再触发，避免惯性滚动一次加载多页。
      if (target.scrollTop < target.clientHeight * PREFETCH_SCREENS) {
        tryLoadOlder()
      }
    }

    // settle 之后解锁，并继续补齐：用户停在顶部时应该一路加载到最早，
    // 而不是要他反复来回滚才一页一页地出。
    const settle = () => {
      if (settleTimer.current !== null) {
        clearTimeout(settleTimer.current)
      }
      settleTimer.current = setTimeout(() => {
        settleTimer.current = null
        loadingRef.current = false
        if (target.scrollTop < target.clientHeight * PREFETCH_SCREENS && tryLoadOlder()) {
          settle()
        }
      }, LOAD_SETTLE_MS)
    }

    const onScrollWithSettle = () => {
      onScroll()
      if (loadingRef.current) {
        settle()
      }
    }

    target.addEventListener('scroll', onScrollWithSettle, { passive: true })
    return () => {
      target.removeEventListener('scroll', onScrollWithSettle)
      if (settleTimer.current !== null) {
        clearTimeout(settleTimer.current)
        settleTimer.current = null
      }
      // 卸载时必须解锁，否则重新挂载后会被上一轮的锁卡住
      loadingRef.current = false
    }
  }, [isMobile, scrollToBottom, session.id])

  const lastIndex = visibleMessages.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column}>
            {visibleMessages.map((message, index) => {
              // isFirst/isLast 按「整段可见消息」算，但只有真正处于首尾时才特殊处理，
              // 窗口化后中间段不应显示「首条」的额外间距。
              const isFirst = startIndex === 0 && index === 0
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
                  streaming={streaming && index === lastIndex && endIndex === messages.length - 1}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              )
            })}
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
