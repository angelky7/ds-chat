import { Component, type ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import styles from './ErrorBoundary.module.css'

/**
 * 兜底错误边界。
 *
 * 之前没有边界：任何一处渲染抛错都会让 React 卸载整棵树，页面直接全屏白，
 * 用户既看不到原因也没有恢复入口。这里兜住异常，给出说明与「重新加载」，
 * 并把简短错误信息显示出来，方便用户截图反馈（完整堆栈由 React 自动打印到控制台）。
 */
const Fallback = ({ detail, onRetry }: { detail: string; onRetry: () => void }) => {
  const t = useTranslate()
  return (
    <div className={styles.root}>
      <div className={styles.card}>
        <h1 className={styles.title}>{t('errorBoundaryTitle')}</h1>
        <p className={styles.desc}>{t('errorBoundaryDescription')}</p>
        <button type="button" className={styles.button} onClick={onRetry}>
          {t('errorBoundaryReload')}
        </button>
        {detail ? <p className={styles.detail}>{detail}</p> : null}
      </div>
    </div>
  )
}

const describeError = (error: unknown) => {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`.slice(0, 300)
  }
  return String(error).slice(0, 300)
}

export class ErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean; detail: string }
> {
  override state = { failed: false, detail: '' }

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, detail: describeError(error) }
  }

  override render() {
    if (this.state.failed) {
      return <Fallback detail={this.state.detail} onRetry={() => window.location.reload()} />
    }
    return this.props.children
  }
}
