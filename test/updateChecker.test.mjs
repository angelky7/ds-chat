/**
 * updateChecker 决策单测：用假全局跑真实模块，验证「何时提示」「忽略后不再提示」「一致时撤横幅」。
 * 不依赖网络与浏览器。
 */
const state = { version: 'A', fetched: 'A', notified: new Map() }

globalThis.localStorage = {
  getItem: (k) => state.notified.get(k) ?? null,
  setItem: (k, v) => state.notified.set(k, String(v)),
  removeItem: (k) => state.notified.delete(k),
}

globalThis.document = {
  visibilityState: 'visible',
  querySelector: () => ({ getAttribute: () => state.version }),
  addEventListener: () => {},
  removeEventListener: () => {},
}

const timers = []
globalThis.window = {
  setTimeout: (fn) => {
    timers.push(fn)
    return timers.length
  },
  clearTimeout: () => {},
  setInterval: (fn) => {
    timers.push(fn)
    return 0
  },
  clearInterval: () => {},
  location: { href: 'https://example.test/app/' },
}

const htmlFor = (version) => `<html><head><meta content="" name="x"><meta content="${version}" name="application-version"></head></html>`
globalThis.fetch = async () => ({ ok: true, text: async () => htmlFor(state.fetched) })

const { checkForUpdate, dismissUpdate } = await import('../.checker-build/src/app/updateChecker.js')

const runCheck = async () => {
  const updates = []
  const upToDate = []
  const stop = checkForUpdate(
    (v) => updates.push(v),
    () => upToDate.push(true)
  )
  // 首次调用把 run 排进 timers；逐个执行并清空
  // 只跑一次性的 setTimeout；轮询定时器在真实环境里重复调用 run，这里不重复触发
  const pending = timers.splice(0).slice(0, 1)
  for (const fn of pending) {
    if (fn.length === 0) {
      await fn()
    }
  }
  stop()
  return { updates, upToDate }
}

const assert = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!ok) process.exitCode = 1
}

// A. 版本不一致 → 提示一次
state.version = 'A'
state.fetched = 'B'
state.notified.clear()
const a1 = await runCheck()
assert('不一致时提示新版本', a1.updates.length === 1 && a1.updates[0] === 'B', JSON.stringify(a1))

// 同一版本再次检测 → 不再提示
const a2 = await runCheck()
assert('同一新版本不重复提示', a2.updates.length === 0, JSON.stringify(a2))

// B. 一致 → 撤横幅，不提示
state.fetched = 'A'
const b = await runCheck()
assert('版本一致时不提示且通知可撤横幅', b.updates.length === 0 && b.upToDate.length === 1, JSON.stringify(b))

// C. 用户忽略某版本 → 该版本不再提示
state.notified.clear()
state.fetched = 'C'
dismissUpdate('C')
const c = await runCheck()
assert('忽略过的版本不再提示', c.updates.length === 0, JSON.stringify(c))

// D. 忽略只影响该版本，其他新版本仍会提示
state.fetched = 'D'
const d = await runCheck()
assert('忽略只针对该版本', d.updates.length === 1 && d.updates[0] === 'D', JSON.stringify(d))

console.log(process.exitCode ? '\n存在失败' : '\n全部通过')