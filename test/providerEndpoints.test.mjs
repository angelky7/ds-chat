/**
 * B6 单测：Anthropic 协议的接口地址拼接不能重复 /v1。
 * 用户把「接口地址」填成 https://host/v1（很自然的写法）时，
 * 旧实现会得到 /v1/v1/messages 并报 404。
 */
// rspack 构建期注入的 API 源常量；单测给出占位值，只要不实际请求
globalThis.__API_ORIGIN__ = 'https://api.example.test'

const { messagesEndpoint, modelsEndpoint } = await import('../.checker-build/src/services/providers.js')

const mk = (protocol, baseUrl, id = 'custom-test') => ({
  id,
  name: 'test',
  protocol,
  protocols: [protocol],
  baseUrl,
  apiKey: 'k',
  model: 'm',
  models: ['m'],
  capabilities: {},
  options: {},
})

const assert = (label, actual, expected) => {
  const ok = actual === expected
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  if (!ok) {
    console.log(`      期望: ${expected}`)
    console.log(`      实际: ${actual}`)
    process.exitCode = 1
  }
}

// 不带 /v1 的自定义地址 → 补一次
assert(
  'anthropic 裸地址补 /v1',
  messagesEndpoint(mk('anthropic', 'https://host')),
  'https://host/v1/messages'
)
// 已带 /v1 → 不重复
assert(
  'anthropic 已带 /v1 不重复',
  messagesEndpoint(mk('anthropic', 'https://host/v1')),
  'https://host/v1/messages'
)
// 带尾斜杠
assert(
  'anthropic 尾斜杠去重',
  messagesEndpoint(mk('anthropic', 'https://host/v1/')),
  'https://host/v1/messages'
)
assert(
  'anthropic 裸地址带尾斜杠',
  messagesEndpoint(mk('anthropic', 'https://host/')),
  'https://host/v1/messages'
)
// 内置 DeepSeek /models 走注入的 API 源（测试里用占位值）
assert(
  'deepseek 的 /models 走根路径',
  modelsEndpoint(mk('anthropic', 'https://api.deepseek.com/anthropic', 'deepseek')),
  'https://api.example.test/models'
)
// 自定义 anthropic 的 /models
assert(
  'anthropic /models 同样去重',
  modelsEndpoint(mk('anthropic', 'https://host/v1')),
  'https://host/v1/models'
)
// OpenAI 协议保持原样
assert(
  'openai 协议路径不变',
  messagesEndpoint(mk('openai', 'https://host/v1')),
  'https://host/v1/chat/completions'
)

console.log(process.exitCode ? '\n存在失败' : '\n全部通过')