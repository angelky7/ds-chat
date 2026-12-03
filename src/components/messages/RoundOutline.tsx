import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import type { Message } from '../../services/chat/types.js'
import { revealMessage } from '../../services/chat/store.js'
import styles from './RoundOutline.module.css'

/** 鼠标从短横线移到面板要跨过一点空隙，留个短暂的宽限期，避免刚展开就闪掉 */
const CLOSE_DELAY_MS = 140

/** 当前轮判定带：视口上方 12% 到下方 42% 之间的那条提问算「正在看」 */
const ACTIVE_ROOT_MARGIN = '-12% 0px -58% 0px'

/**
 * 对话内的轮次导航，一比一复刻 DeepSeek 官网的形态：
 * - 收起时右侧是一列 8×2 的短横线，当前轮是同一元素放大 1.5 倍并变蓝；
 * - 鼠标移上去整列展开，每行显示「摘要 + 短横线」，摘要单行省略，移开自动收起；
 * - 点击某一行跳到那一轮。
 * 展开时停到最新一轮；只在横屏显示（竖屏由移动端布局接管）。
 *
 * 尺寸取自官网实测：容器 240×300、圆角 16、右距 16；行 210×30、右对齐；
 * 摘要 13px/20px、右侧留 12px；短横线 8×2、圆角 4px。
 */
export const RoundOutline = ({
  sessionId,
  messages,
}: {
  sessionId: string
  messages: Message[]
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const [hovered, setHovered] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const open = hovered

  const rounds = useMemo(() => messages.filter((item) => item.role === 'user'), [messages])

  const summaries = useMemo(
    () =>
      rounds.map((message) => {
        const oneLine = message.content.replace(/\s+/g, ' ').trim()
        if (!oneLine) {
          return message.files.length > 0 ? t('roundOutlineAttachment') : '—'
        }
        return oneLine
      }),
    [rounds, t]
  )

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
    },
    []
  )

  // 初始与轮次增减时停到最新一轮
  useEffect(() => {
    const list = listRef.current
    if (!list) {
      return
    }
    list.scrollTop = list.scrollHeight
  }, [rounds.length])

  // 当前轮变化时把它滚进可见区（官网行为：只滚动到刚好可见，block: 'nearest'）。
  // 正文往上翻时导航跟着上移，不会一直卡在最底部。
  useEffect(() => {
    if (!activeId) {
      return
    }
    const list = listRef.current
    if (!list) {
      return
    }
    const row = list.querySelector<HTMLElement>(`[data-round-outline-id="${activeId}"]`)
    if (!row) {
      return
    }
    const listRect = list.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    if (rowRect.top < listRect.top) {
      list.scrollTop -= listRect.top - rowRect.top
    } else if (rowRect.bottom > listRect.bottom) {
      list.scrollTop += rowRect.bottom - listRect.bottom
    }
  }, [activeId])

  // 当前轮：取进入视口中部的那条用户消息
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || rounds.length === 0) {
      return
    }
    const nodes = rounds
      .map((message) => document.querySelector(`[data-message-id="${message.id}"]`))
      .filter((node): node is Element => node !== null)
    if (nodes.length === 0) {
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((entry) => entry.isIntersecting).at(-1)
        const id = visible?.target.getAttribute('data-message-id')
        if (id) {
          setActiveId(id)
        }
      },
      { rootMargin: ACTIVE_ROOT_MARGIN, threshold: 0 }
    )
    nodes.forEach((node) => observer.observe(node))
    return () => observer.disconnect()
  }, [rounds])

  if (isMobile || rounds.length < 2) {
    return null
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
      <div className={styles.list} ref={listRef} data-round-outline-list>
        {rounds.map((message, index) => {
          const active = activeId === message.id
          return (
            <button
              key={message.id}
              type="button"
              className={clsx(styles.row, active && styles.active)}
              data-round-outline-item
              data-round-outline-id={message.id}
              title={message.content.trim() || summaries[index]}
              aria-current={active ? 'true' : undefined}
              onClick={() => {
                revealMessage(sessionId, message.id)
                setActiveId(message.id)
              }}
            >
              <span className={styles.label}>{summaries[index]}</span>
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
      </div>
    </div>
  )
}
