import { useEffect, useLayoutEffect, useState } from 'react'
import { useTranslate } from '../i18n/index.js'
import { useSettings } from '../services/settings.js'
import { checkForUpdate, dismissUpdate } from './updateChecker.js'
import { useShallow } from 'zustand/react/shallow'
import { applyAppearance, useAppearance } from '../services/appearance.js'
import { useTheme } from './theme.js'
import { useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'
import {
  bindChatPersistence,
  initChat,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { Welcome } from '../components/session/Welcome.js'
import { ensureApiKey } from '../components/settings/settingsDialogState.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { BackupProgressDialog } from '../components/settings/BackupProgressDialog.js'
import { HistorySearch } from '../components/search/HistorySearch.js'
import { openHistorySearch } from '../components/search/historySearchState.js'
import { Toast } from '../components/base/Toast.js'
import { showToast } from '../components/base/toastState.js'
import { onUploadNotice } from '../services/attachments.js'
import { Button } from '../components/base/Button.js'
import { stopReadAloud } from '../services/speech/readAloud.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import styles from './App.module.css'

export const App = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const locale = useSettings((state) => state.locale)
  // 移动端侧边栏以独立抽屉管理开合状态
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && !isMobile
  const ready = useChatStore((state) => state.ready)
  const initError = useChatStore((state) => state.initError)
  const saveError = useChatStore((state) => Object.values(state.sessionSaveErrors).some(Boolean))
  const importingHistory = useChatStore((state) => state.importingHistory)
  const session = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
      ? state.sessionCache[state.activeId]
      : undefined
  )
  const sessionLoadError = useChatStore((state) =>
    state.activeId === null ? false : state.sessionLoadErrors[state.activeId] === true
  )
  const frameRef = useMobileViewport(isMobile)
  const streaming = useChatStore((state) =>
    state.activeId === null ? false : Object.hasOwn(state.streaming, state.activeId)
  )
  const activeId = useChatStore((state) => state.activeId)
  const theme = useTheme()
  // 外观只需要在顶层字段真正变化时重新应用样式；整店订阅会让流式期间的每次更新
  // 都重渲染整个 App（含侧栏、设置、搜索结果等兄弟节点）。
  const appearance = useAppearance(useShallow((state) => state))
  const [updateVersion, setUpdateVersion] = useState<string | null>(null)

  usePreventPageScroll(isMobile)

  useEffect(
    () =>
      checkForUpdate(
        (version) => setUpdateVersion(version),
        // 抓到的版本与当前一致时撤掉横幅，避免「已经刷新过还一直提示」
        () => setUpdateVersion(null)
      ),
    []
  )

  /** 带时间戳重载，强制绕过缓存的旧 HTML/JS */
  const reloadLatest = () => {
    const url = new URL(window.location.href)
    url.searchParams.set('__v', String(Date.now()))
    window.location.href = url.href
  }

  // 头像、气泡与背景写进 CSS 变量；主题切换时按对应主题的配置重新应用
  useLayoutEffect(() => {
    applyAppearance(appearance, theme)
  }, [appearance, theme])

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  // 文件数、存储空间达到上限时，附件上只显示「上传失败」，原因用 toast 说明
  useEffect(() => onUploadNotice(showToast), [])
  useEffect(bindChatPersistence, [])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 切换会话时停止朗读
  useEffect(stopReadAloud, [activeId])
  // 移动端选中会话、切换布局后收起抽屉
  useEffect(closeMobileSider, [activeId, isMobile])

  useEffect(() => {
    void initChat()
    // 首次打开先在设置里输入 API Key
    ensureApiKey()
  }, [])

  // Ctrl/Cmd+K 打开历史搜索，与侧边栏入口共用同一个弹窗
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        openHistorySearch()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <>
      <div ref={frameRef} className={styles.frame}>
        {isMobile ? <MobileSider /> : siderCollapsed ? null : <Sider />}
        <main className={styles.main}>
          {updateVersion ? (
            <div className={styles.updateBannerRow}>
              <button type="button" className={styles.updateBanner} onClick={reloadLatest}>
                {t('updateAvailable')}
              </button>
              <button
                type="button"
                className={styles.updateBannerDismiss}
                aria-label={t('updateDismiss')}
                onClick={() => {
                  // 记住被忽略的版本：同一个版本不再打扰
                  dismissUpdate(updateVersion)
                  setUpdateVersion(null)
                }}
              >
                ✕
              </button>
            </div>
          ) : null}
          {saveError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('sessionSaveFailed')}</span>
              <Button
                variant="outlined"
                size="s"
                disabled={importingHistory}
                onClick={retrySaveSessions}
              >
                {t('retry')}
              </Button>
            </div>
          ) : null}
          <div className={styles.content}>
            {siderCollapsed && !session ? (
              <CollapsedSider className={styles.collapsedBar} />
            ) : null}
            {!ready || (activeId !== null && !session) ? (
              <div className={styles.loadingView}>
                {isMobile ? <MobileHeader /> : null}
                <div className={styles.loadingState} role="status" aria-live="polite">
                  <span>
                    {(!ready ? initError : sessionLoadError)
                      ? t(!ready ? 'sessionListLoadFailed' : 'sessionLoadFailed')
                      : t('sessionLoading')}
                  </span>
                  {(!ready ? initError : sessionLoadError) ? (
                    <Button
                      variant="outlined"
                      size="m"
                      onClick={() => {
                        if (!ready) {
                          void initChat()
                        } else if (activeId !== null) {
                          selectSession(activeId)
                        }
                      }}
                    >
                      {t('retry')}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : session ? (
              <SessionView
                session={session}
                streaming={streaming}
                siderCollapsed={siderCollapsed}
              />
            ) : (
              <Welcome />
            )}
          </div>
        </main>
        <SearchPanel />
        {/* 移动端设置是全屏页面，放在 frame 内才能跟着可视视口收缩 */}
        <SettingsDialog />
      </div>
      <HistorySearch />
      {/* 备份进度挂在根节点：整库替换期间设置弹窗可能被收起，进度不该跟着消失 */}
      <BackupProgressDialog />
      <Toast />
    </>
  )
}
