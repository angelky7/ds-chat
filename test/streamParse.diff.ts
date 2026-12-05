/**
 * 增量 Markdown 解析的差分测试。
 *
 * 核心性质：**任意时刻**，用增量解析得到的 AST 必须与「拿当前文本从头全量解析」完全一致。
 * 只要有一条不成立，就说明缓存切分破坏了语义 —— 绝不允许上线。
 *
 * 运行：pnpm exec tsc -p test/tsconfig.test.json && node <outDir>/test/streamParse.diff.js
 */
import { toMdAst, type ParseOptions } from '../src/services/markdown/parse.js'
import { parseStream, type ParseCache } from '../src/services/markdown/streamParse.js'
import type { Source } from '../src/services/chat/view.js'
import type { Root } from 'mdast'

const source = (index: number): Source => ({ index, url: `https://e.com/${index}`, title: `源${index}` }) as Source

const SAMPLES: { name: string; text: string }[] = [
  { name: '普通段落', text: '第一段。\n\n第二段，带 **加粗** 与 `代码`。\n\n第三段。\n' },
  { name: '标题与列表', text: '## 标题\n\n- 一\n- 二\n- 三\n\n## 下一个\n\n- 四\n' },
  { name: '松散列表（空行分隔的列表项）', text: '- 一\n\n- 二\n\n- 三\n\n段落\n' },
  { name: '代码围栏', text: '说明：\n\n```ts\nconst a = 1\nconst b = 2\n```\n\n后记。\n' },
  { name: '未闭合代码围栏', text: '说明：\n\n```ts\nconst a = 1\n' },
  { name: '表格', text: '前文\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n\n后文\n' },
  { name: 'setext 标题', text: '标题文字\n====\n\n正文\n\n小标题\n----\n\n正文二\n' },
  { name: '块级公式', text: '前文\n\n$$\n\\int_0^1 x dx\n$$\n\n后文\n' },
  { name: '块引用', text: '> 引用一\n>\n> 引用二\n\n普通段落\n\n> 另一个引用\n' },
  { name: '引用式链接定义', text: '见 [文档][ref]。\n\n[ref]: https://example.com\n\n后续段落\n' },
  { name: '脚注', text: '正文[^1]。\n\n[^1]: 脚注内容\n\n后续\n' },
  { name: '删除线与行内公式', text: '这是 ~~删除~~ 与 $x^2$ 混排的一段。\n\n下一段\n' },
  { name: '带引用角标', text: '结论 A[citation:1]，以及 B[citation:2]。\n\n下一段[citation:3]。\n' },
  { name: 'HTML 块', text: '<div>一段 HTML</div>\n\n普通段落\n' },
  { name: '分隔线', text: '前文\n\n---\n\n后文\n' },
  { name: '多级嵌套列表', text: '- 一\n  - 一甲\n  - 一乙\n- 二\n\n段落\n' },
  { name: '超长单段', text: '这是一段没有任何空行的长文本。'.repeat(200) + '\n' },
  { name: '混合长文', text: Array.from({ length: 30 }, (_, i) => `## 第 ${i + 1} 节\n\n段落 ${i + 1}，含 **粗体** 与 \`code\`。\n\n- 条目 A${i}\n- 条目 B${i}\n\n\`\`\`ts\nfunction f${i}(n: number) { return n * ${i} }\n\`\`\`\n\n| A | B |\n| --- | --- |\n| ${i} | ${i * 2} |\n`).join('\n') },
]

/** 去掉 position（增量解析的节点位置相对尾段，比较时应忽略），citation 只比 index */
const normalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(obj)) {
      if (key === 'position') continue
      if (key === 'source') {
        out.source = { index: (obj.source as { index?: unknown })?.index }
        continue
      }
      out[key] = normalize(obj[key])
    }
    return out
  }
  return value
}

const equal = (a: unknown, b: unknown) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b))

let checks = 0
let failures = 0
let reusedFrames = 0
let fullParses = 0
const report = (label: string, detail: unknown) => {
  failures += 1
  if (failures <= 6) {
    console.error(`✗ ${label}`)
    console.error('  ' + JSON.stringify(detail).slice(0, 640))
  }
}

const optionsList: { label: string; options: ParseOptions }[] = [
  { label: '无 sources', options: { sources: undefined, disableLink: false } },
  { label: '有 sources', options: { sources: [source(1), source(2), source(3)], disableLink: false } },
  { label: 'disableLink', options: { sources: undefined, disableLink: true } },
]

const runSample = (name: string, text: string, options: ParseOptions, label: string, chunk: number) => {
  let cache: ParseCache | null = null
  for (let i = 1; i <= text.length; i += chunk) {
    const prefix = text.slice(0, i)
    // 统计是否真的走了复用路径（否则测试可能因为一直回退全量而"虚假通过"）
    if (cache !== null && cache.prefix.length > 0 && prefix.startsWith(cache.prefix)) {
      reusedFrames += 1
    } else {
      fullParses += 1
    }
    const result = parseStream(prefix, options, cache)
    cache = result.cache
    const full = toMdAst(prefix, options)
    checks += 1
    if (!equal(result.ast, full)) {
      report(`${name} / ${label} / 前缀 ${i}`, { incremental: result.ast, full })
      return
    }
    // 渲染一致性：stableCount 之后的节点必须与实际 children 对得上
    if (result.stableCount > result.ast.children.length) {
      report(`${name} / ${label} / 前缀 ${i} / stableCount 越界`, {
        stableCount: result.stableCount,
        children: result.ast.children.length,
      })
      return
    }
  }
  const tail = text.slice(0, text.length)
  const final = parseStream(tail, options, cache)
  if (!equal(final.ast, toMdAst(tail, options))) {
    report(`${name} / ${label} / 最终态`, { incremental: final.ast, full: toMdAst(tail, options) })
  }
  checks += 1
}

/** 内容整体替换（编辑、切分支、重新生成）：缓存必须失效，结果仍要对 */
const runReplace = (first: string, second: string, options: ParseOptions) => {
  let cache: ParseCache | null = null
  for (let i = 1; i <= first.length; i += 37) {
    cache = parseStream(first.slice(0, i), options, cache).cache
  }
  const result = parseStream(second, options, cache)
  checks += 1
  if (!equal(result.ast, toMdAst(second, options))) {
    report(`内容替换`, { incremental: result.ast, full: toMdAst(second, options) })
  }
}

console.log('=== 增量解析差分测试 ===')
for (const sample of SAMPLES) {
  for (const { label, options } of optionsList) {
    for (const chunk of [1, 3, 17, 97]) {
      runSample(sample.name, sample.text, options, `${label}·步长${chunk}`, chunk)
    }
  }
}
for (const { options } of optionsList) {
  runReplace('## 甲\n\n第一段\n\n第二段\n', '## 乙\n\n完全不同的内容\n\n- 列表\n', options)
  runReplace('短', SAMPLES[17].text, options)
}

// 同一份文本反复喂（节流可能重复给出相同内容）必须稳定
{
  const text = SAMPLES[17].text
  const stableOptions: ParseOptions = { sources: undefined, disableLink: false }
  let cache: ParseCache | null = null
  for (let round = 0; round < 3; round++) {
    cache = parseStream(text, stableOptions, cache).cache
  }
  checks += 1
  const finalAst: Root = parseStream(text, stableOptions, cache).ast
  if (!equal(finalAst, toMdAst(text, stableOptions))) {
    report('重复相同内容', { finalAst })
  }
}

console.log(`\n断言数 = ${checks}，失败 = ${failures}`)
console.log(`复用路径帧数 = ${reusedFrames}，全量回退帧数 = ${fullParses}`)
if (reusedFrames < 500) {
  console.error('复用路径覆盖不足，测试无法证明增量有效')
  process.exit(1)
}
if (failures > 0) {
  console.error('差分测试未通过')
  process.exit(1)
}
console.log('差分测试全部通过 ✓')
