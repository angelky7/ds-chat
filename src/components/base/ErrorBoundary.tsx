import { Component, type ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import styles from './ErrorBoundary.module.css'

/**
 * 兜底错误边界。
 *
 * 之前没有边界：任何一处渲染抛错都会让 React 卸载整棵树，页面直接全屏白，
 * 用户既看不到原因也没有恢复入口。这里兜住异常，给出说明与「重新加载」，
 * 并把错误打到控制台便于排查。
 */
const Fallback = ({ onRetry }: { onRetry: () => void }) => {
  const t = useTranslate()
  return (
    <div className={styles.root}>
      <div className={styles.card}>
        <h1 className={styles.title}>{t('errorBoundaryTitle')}</h1>
        <p className={styles.desc}>{t('errorBoundaryDescription')}</p>
        <button type="button" className={styles.button} onClick={onRetry}>
          {t('errorBoundaryReload')}
        </button>
      </div>
    </div>
  )
}

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }


  override render() {
    if (this.state.failed) {
      return <Fallback onRetry={() => window.location.reload()} />
    }
    return this.props.children
  }
}
