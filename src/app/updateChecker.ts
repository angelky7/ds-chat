/**
 * 新版本检测：纯静态托管 + 浏览器（尤其 iOS Safari）可能长期缓存入口 HTML 与 JS，
 * 用户刷新 App 后未必拿到新构建。这里在页面空闲时用 no-store 重新取一次入口 HTML，
 * 比对构建的版本号，发现不一致就通知界面提示刷新，避免一直用旧代码踩已修复的问题。
 *
 * 两个必须注意的点（否则会出现「已经是最新了还一直提示」）：
 * 1. 抓取时带上一次性时间戳：`cache: 'no-store'` 只绕过浏览器缓存，
 *    绕不过 GitHub Pages 的 CDN 边缘缓存，可能拿回旧 HTML 而误判成「有新版本」。
 * 2. 只比「不一致」会比新旧更容易误报；因此记住「已经提示过/用户忽略过」的版本，
 *    并在抓到的版本与当前一致时回调 onUpToDate，让界面把横幅撤掉。
 */

const currentVersion = (): string =>
  document.querySelector('meta[name="application-version"]')?.getAttribute('content') ?? ''

/** 入口 HTML 与当前页面同源同目录；带时间戳避开边缘缓存。 */
const entryUrl = (): string => {
  const url = new URL('index.html', window.location.href)
  url.searchParams.set('__v', String(Date.now()))
  return url.href
}

/** 已经提示过的版本号：同一个版本只提示一次。 */
const NOTIFIED_KEY = 'chat-demo:update-notified'
/** 用户主动忽略的版本号：忽略后不再为这个版本提示。 */
const DISMISSED_KEY = 'chat-demo:update-dismissed'

const read = (key: string): string => {
  try {
    return localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value)
  } catch {
    // 隐私模式或存储被禁用：退化为每次都提示，不影响使用
  }
}

/** 用户点了横幅上的「忽略」：这个版本不再提示 */
export const dismissUpdate = (version: string) => {
  if (version) {
    write(DISMISSED_KEY, version)
  }
}

export const checkForUpdate = (
  onUpdate: (version: string) => void,
  onUpToDate?: () => void
): (() => void) => {
  let cancelled = false

  const run = async () => {
    const current = currentVersion()
    if (!current) {
      return
    }
    try {
      const response = await fetch(entryUrl(), { cache: 'no-store', credentials: 'omit' })
      if (!response.ok) {
        return
      }
      const html = await response.text()
      // HtmlRspackPlugin 输出的属性顺序可能是 content 在前 name 在后，两种都匹配。
      const meta = html.match(/<meta[^>]*application-version[^>]*>/i)?.[0]
      const latest = meta?.match(/content=["']([^"']*)["']/i)?.[1] ?? ''
      if (cancelled || !latest) {
        return
      }
      if (latest === current) {
        // 抓到的就是当前构建：把可能残留的横幅撤掉
        onUpToDate?.()
        return
      }
      if (read(NOTIFIED_KEY) === latest || read(DISMISSED_KEY) === latest) {
        return
      }
      write(NOTIFIED_KEY, latest)
      onUpdate(latest)
    } catch {
      // 离线或被拦截时静默，不影响使用
    }
  }

  // 首次加载完成后稍等再查，避免抢占启动时的网络与主线程
  const first = window.setTimeout(run, 2000)
  // 页面重新可见时再查一次：用户切回来通常正是想继续用最新版本
  const onVisible = () => {
    if (document.visibilityState === 'visible') {
      void run()
    }
  }
  document.addEventListener('visibilitychange', onVisible)
  // 兜底轮询：长时间停留的页面也能在发布后 5 分钟内看到提示
  const poll = window.setInterval(run, 5 * 60 * 1000)

  return () => {
    cancelled = true
    window.clearTimeout(first)
    window.clearInterval(poll)
    document.removeEventListener('visibilitychange', onVisible)
  }
}