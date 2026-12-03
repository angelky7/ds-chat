import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import type { Message } from '../../services/chat/types.js'
import { revealMessage } from '../../services/chat/store.js'
import styles from './RoundOutline.module.css'

/** 摘要取提问开头这么多个字符，超出加省略号（一行放得下的量） */
const SUMMARY_LENGTH = 13

/** 鼠标从按钮移到面板要跨过一点空隙，留个短暂的宽限期，避免刚打开就闪掉 */
const CLOSE_DELAY_MS = 140

/**
 * 对话内的轮次导航：只列出每一轮的用户提问，点一条跳到那一轮。
 * 当前轮按消息在视口里的位置判定，滚动时跟着变。
 * 桌面端鼠标移上去就展开，移开自动收起；点击按钮则固定展开（键盘与触屏入口），Esc 收起。
 * 每次展开都从第一条问题开始，不沿用上一次的滚动位置。
 * 移动端先不显示（屏幕窄，浮层会压住正文）。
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
  /** 鼠标是否停在导航上（含面板）——临时展开 */
  const [hovered, setHovered] = useState(false)
  /** 点击按钮固定的展开态：键盘与触屏用户靠它 */
  const [pinned, setPinned] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const open = hovered || pinned

  const rounds = useMemo(() => messages.filter((item) => item.role === 'user'), [messages])

  const summaries = useMemo(
    () =>
      rounds.map((message) => {
        const oneLine = message.content.replace(/\s+/g, ' ').trim()
        if (!oneLine) {
          return message.files.length > 0 ? t('roundOutlineAttachment') : '—'
        }
        return oneLine.length > SUMMARY_LENGTH
          ? `${oneLine.slice(0, SUMMARY_LENGTH)}…`
          : oneLine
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

  // 展开时从第一条开始：不把上一次读到一半的位置带过来。
  useEffect(() => {
    if (open && panelRef.current) {
      panelRef.current.scrollTop = 0
    }
  }, [open])

  // 展开状态下 Esc 收起（固定展开与悬停展开都适用）
  useEffect(() => {
    if (!open) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        cancelClose()
        setPinned(false)
        setHovered(false)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  // 当前轮：取进入视口中部的那条用户消息
  useEffect(() => {
    if (!open || typeof IntersectionObserver === 'undefined' || rounds.length === 0) {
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
      { rootMargin: '-12% 0px -58% 0px', threshold: 0 }
    )
    nodes.forEach((node) => observer.observe(node))
    return () => observer.disconnect()
  }, [open, rounds])

  if (isMobile || rounds.length < 2) {
    return null
  }

  return (
    <div
      className={clsx(styles.root, open && styles.expanded)}
      onMouseEnter={() => {
        cancelClose()
        setHovered(true)
      }}
      onMouseLeave={scheduleClose}
    >
      <button
        type="button"
        className={styles.toggle}
        aria-label={t('roundOutline')}
        aria-expanded={open}
        onClick={() => {
          // 收起时把悬停态一起清掉：鼠标还停在按钮上，否则点了也关不掉。
          if (pinned) {
            cancelClose()
            setHovered(false)
          }
          setPinned((value) => !value)
        }}
      >
        <span />
        <span />
        <span />
      </button>
      {open ? (
        // 面板自己也要算作「鼠标还在导航上」，否则从按钮移进面板的途中会先收起
        <div
          className={styles.panel}
          ref={panelRef}
          onMouseEnter={() => {
            cancelClose()
            setHovered(true)
          }}
        >
          {rounds.map((message, index) => (
            <button
              key={message.id}
              type="button"
              className={clsx(styles.item, activeId === message.id && styles.active)}
              title={message.content.trim() || summaries[index]}
              onClick={() => {
                revealMessage(sessionId, message.id)
                setActiveId(message.id)
              }}
            >
              <span className={styles.label}>{summaries[index]}</span>
              <span className={styles.bar} aria-hidden="true" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
