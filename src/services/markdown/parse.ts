import type { Node as MdAstNode, Nodes, Parent, RootContent, Root, Text } from 'mdast'
import { findAndReplace } from 'mdast-util-find-and-replace'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-llm-math'
import type { Source } from '../chat/view.js'

/** 正文里的 [citation:N]，已换成对应来源 */
export interface CitationNode extends MdAstNode {
  type: 'citation'
  source: Source
}

declare module 'mdast' {
  interface RootContentMap {
    citation: CitationNode
  }

  interface PhrasingContentMap {
    citation: CitationNode
  }
}

/** 解析与定型共用的选项 */
export type ParseOptions = { sources: Source[] | undefined; disableLink: boolean }

const text = (value: string): Text => ({ type: 'text', value })

/** 只做语法解析，不做任何改写；节点带 position，增量切分依赖它 */
export const parseMarkdown = (input: string): Root =>
  fromMarkdown(input, {
    extensions: [
      // codeIndented 语法导致有前导空格的列表无法正常渲染
      { ...gfm(), disable: { null: ['codeIndented'] } },
      math({ singleDollarTextMath: true }),
    ],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  })

/** 把 [citation:N] 换成角标节点；找不到来源的直接去掉 */
const applyCitations = (root: Root, sources: Source[]) => {
  const sourcesByIndex = new Map(sources.map((source) => [source.index, source]))
  findAndReplace(
    root,
    [
      /\[citation:(\d+)\]/g,
      (_: string, index: string): CitationNode | '' => {
        const source = sourcesByIndex.get(Number(index))
        return source ? { type: 'citation', source } : ''
      },
    ],
    { ignore: ['linkReference'] }
  )
}

/**
 * 把节点塑形成渲染器可直接用的形态（就地修改并返回替换后的节点数组）：
 * - disableLink 时链接只保留文字
 * - 删除线保留原样的 ~ 定界符，脚注、引用式链接与定义显示原文
 *
 * `input` 必须是「该节点最初被解析的那段文本」：raw 按 position 回切原文，
 * 增量解析时被复用的节点来自尾部那段，所以这里要跟着传尾段。
 */
export const finalizeNode = (node: Nodes, input: string, options: ParseOptions): Nodes[] => {
  const raw = (target: Nodes) =>
    input.slice(target.position?.start.offset, target.position?.end.offset)
  // 先处理子节点，再按需把当前节点换成若干节点
  const simplify = (current: Nodes): Nodes[] => {
    if ('children' in current) {
      ;(current as Parent).children = current.children.flatMap(simplify) as RootContent[]
    }
    switch (current.type) {
      case 'link':
        return options.disableLink ? current.children : [current]
      case 'delete': {
        // 解析器保证首尾定界符等长
        const delimiter = raw(current).match(/^~+/)?.[0] ?? ''
        return [text(delimiter), ...current.children, text(delimiter)]
      }
      case 'footnoteReference':
      case 'imageReference':
      case 'linkReference':
        return [text(raw(current))]
      case 'footnoteDefinition':
      case 'definition':
        return [{ type: 'paragraph', children: [text(raw(current))] }]
      default:
        return [current]
    }
  }
  return simplify(node)
}

/** 对一组顶层子节点做 citation 替换与定型；返回可直接渲染的节点 */
export const finalizeChildren = (
  children: RootContent[],
  input: string,
  options: ParseOptions
): RootContent[] => {
  const root: Root = { type: 'root', children }
  if (options.sources) {
    applyCitations(root, options.sources)
  }
  const out: RootContent[] = []
  for (const child of root.children) {
    for (const node of finalizeNode(child, input, options)) {
      out.push(node as RootContent)
    }
  }
  return out
}

/**
 * 解析正文，并把渲染器不单独处理的节点提前换掉，渲染时无需再读原文。
 * 一次性全量解析；流式场景走 streamParse 的增量路径。
 */
export function toMdAst(input: string, options: ParseOptions): Root {
  const parsed = parseMarkdown(input)
  return { type: 'root', children: finalizeChildren(parsed.children, input, options) }
}
