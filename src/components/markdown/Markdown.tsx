import { memo, useMemo, useRef } from 'react'
import type { Source } from '../../services/chat/view.js'
import { parseStream, type ParseCache } from '../../services/markdown/streamParse.js'
import { useScrollToBottom } from '../messages/scrollContext.js'
import { MarkdownAstRenderer } from './MarkdownAstRenderer.js'
import { useThrottleMarkdownRender } from './useThrottleMarkdownRender.js'
import './markdown.css'
import './highlight.css'

/**
 * 渲染链路：节流 → 增量解析 → 渲染。
 *
 * 流式时每帧只解析「最后还在写的那一块」，已完成块的节点原样复用；
 * 渲染层再按「已完成 / 正在长」拆成两段，让前者整块跳过。
 */
export const Markdown = memo(function Markdown({
  content,
  loading,
  cacheKey,
  className,
  disableLink,
  sources,
}: {
  content: string
  loading: boolean
  cacheKey: string
  className?: string
  disableLink: boolean
  sources?: Source[]
}) {
  const scrollToBottom = useScrollToBottom()
  const throttledMarkdown = useThrottleMarkdownRender(content, loading)
  // 增量解析缓存：每条消息一个实例，互不干扰。
  // 放在 ref 里是因为它只是加速用的中间态，不该触发重渲染。
  const parseCacheRef = useRef<ParseCache | null>(null)
  const parsed = useMemo(() => {
    if (!throttledMarkdown) {
      parseCacheRef.current = null
      return null
    }
    const result = parseStream(
      throttledMarkdown,
      { sources, disableLink },
      parseCacheRef.current
    )
    parseCacheRef.current = result.cache
    return result
  }, [throttledMarkdown, sources, disableLink])

  return parsed ? (
    <MarkdownAstRenderer
      key={cacheKey}
      className={className}
      ast={parsed.ast}
      loading={loading}
      stableCount={parsed.stableCount}
      onUpdate={scrollToBottom}
    />
  ) : null
})
