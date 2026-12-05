import type { Root, RootContent } from 'mdast'
import { finalizeChildren, parseMarkdown, type ParseOptions } from './parse.js'

/**
 * 流式 Markdown 的增量解析。
 *
 * 背景：回答是一段段流进来的，旧实现每收到一小块就把整篇重新解析一遍。
 * 一篇写完的正文（几十 KB）单次解析要几十毫秒，长回答时会出现明显卡顿。
 *
 * 做法：Markdown 是「追加式」的 —— 除了最后一块，前面所有块的源文本一旦写完就不再变。
 * 因此每帧只需要解析「最后还没写完的那一块」，前面已完成的块直接复用上一帧的结果。
 *
 * 正确性边界（这几条是必须的，不是保守）：
 * 1. 引用式链接定义、脚注定义是**全局**的：后面出现一行 `[x]: url` 会把前面所有
 *    `[x]` 引用变成链接。存在定义时放弃缓存，整篇重解析。
 * 2. 只会「最后一块」还在变。列表/引用块即使后续追加同类内容，也只会被并入最后一个
 *    节点，所以「除最后一块外都可定型」是安全的。
 * 3. 前缀必须真正是上一帧的延续（`input.startsWith(prefix)`）；编辑、切分支、
 *    重新生成导致内容整体替换时直接丢弃缓存、整篇重解析。
 *
 * 只要有任意一条不满足，就退化成整篇解析 —— 最坏情况只是慢，不会渲染错。
 */
export type ParseCache = {
  /** 已被 nodes 覆盖的源文本 */
  prefix: string
  /** 已定型、可直接渲染的顶层节点 */
  nodes: RootContent[]
  /** 影响解析结果的选项指纹；不一致就丢弃缓存 */
  signature: string
}

/** 引用式链接定义 `[x]: url` 与脚注定义 `[^x]: ...` 会让先前节点变义 */
const HAS_DEFINITION = /^ {0,3}\[(?!\^)[^\]\n]+\]:|^ {0,3}\[\^[^\]\n]+\]:/m

const signatureOf = (options: ParseOptions) =>
  `${options.disableLink ? 1 : 0}|${
    options.sources ? options.sources.map((source) => source.index).join(',') : ''
  }`

/** 取节点的结束偏移；没有 position 时返回 null（调用方据此放弃推进） */
const endOffsetOf = (node: RootContent): number | null => {
  const end = node.position?.end?.offset
  return typeof end === 'number' ? end : null
}

/**
 * 增量解析入口。
 * 返回可直接渲染的 AST，以及供下一帧继续复用的缓存。
 */
export const parseStream = (
  input: string,
  options: ParseOptions,
  cache: ParseCache | null
): { ast: Root; cache: ParseCache; stableCount: number } => {
  const signature = signatureOf(options)
  const reusable =
    cache !== null &&
    cache.signature === signature &&
    cache.prefix.length <= input.length &&
    input.startsWith(cache.prefix) &&
    !HAS_DEFINITION.test(input)

  // 可复用就只解析尾部；否则 tail 就是整篇
  const basePrefix = reusable ? cache.prefix : ''
  const baseNodes: RootContent[] = reusable ? cache.nodes : []
  const tail = reusable ? input.slice(basePrefix.length) : input

  const tailChildren = parseMarkdown(tail).children
  // 最后一块还在长，不定型；之前的所有块本帧就可以固化
  const stableCount = Math.max(0, tailChildren.length - 1)

  let prefix = basePrefix
  let nodes = baseNodes
  // 未能确定前缀边界时，把本帧的稳定块也并进 live 一起渲染，避免丢内容
  let liveStart = stableCount
  if (stableCount > 0) {
    const stable = tailChildren.slice(0, stableCount)
    const lastEnd = endOffsetOf(stable[stable.length - 1])
    if (lastEnd !== null) {
      // 用最后一个固化节点的结束位置作为新的前缀长度
      nodes = [...baseNodes, ...finalizeChildren(stable, tail, options)]
      prefix = input.slice(0, basePrefix.length + lastEnd)
    } else {
      // 拿不到位置就不推进，宁可少复用一块，也不能让前缀与渲染内容错位
      liveStart = 0
    }
  }

  const live = finalizeChildren(tailChildren.slice(liveStart), tail, options)
  return {
    ast: { type: 'root', children: [...nodes, ...live] },
    cache: { prefix, nodes, signature },
    stableCount: nodes.length,
  }
}
