import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import {
  requestCancelBackup,
  useBackupProgress,
} from '../../services/chat/history/backupProgress.js'
import { formatSize } from '../../services/attachments.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import styles from './BackupProgressDialog.module.css'

/** 备份中途关掉弹窗只会让人以为已经取消，所以 Esc 与遮罩点击都不响应。 */
const stayOpen = () => {}

/**
 * 导入/导出进度弹窗：挂在应用根节点，桌面弹窗与移动端整页设置都复用同一个。
 * 检查阶段没有可细分的进度，用不确定态的滑动条，不编百分比。
 */
export const BackupProgressDialog = () => {
  const t = useTranslate()
  const operation = useBackupProgress((state) => state.operation)
  const stage = useBackupProgress((state) => state.stage)
  const done = useBackupProgress((state) => state.done)
  const total = useBackupProgress((state) => state.total)
  const unit = useBackupProgress((state) => state.unit)
  const cancelled = useBackupProgress((state) => state.cancelled)

  if (operation === null) {
    return null
  }

  const exporting = operation === 'export'
  // 读取/打包阶段都拿得到总量；检查阶段没有，进度条走不确定态。
  const percent =
    stage === 'checking' || total <= 0 ? null : Math.min(100, Math.floor((done / total) * 100))
  const amount =
    total > 0
      ? unit === 'bytes'
        ? `${formatSize(done)} / ${formatSize(total)}`
        : `${done} / ${total}`
      : ''
  const detail = [percent === null ? '' : `${percent}%`, amount].filter(Boolean).join(' · ')
  const label =
    stage === 'checking'
      ? t('historyBackupProgressChecking')
      : exporting
        ? t(
            stage === 'reading'
              ? 'historyBackupProgressReadingExport'
              : 'historyBackupProgressWritingExport'
          )
        : t(
            stage === 'reading'
              ? 'historyBackupProgressReadingImport'
              : 'historyBackupProgressWritingImport'
          )
  // 导入的最后一次整库替换是单个 IndexedDB 事务，中途取消没有意义。
  const cancelDisabled = cancelled || (!exporting && stage === 'writing')

  return (
    <Modal
      title={t(exporting ? 'historyBackupProgressExportTitle' : 'historyBackupProgressImportTitle')}
      className={styles.dialog}
      onClose={stayOpen}
      footer={
        <Button variant="outlined" size="m" disabled={cancelDisabled} onClick={requestCancelBackup}>
          {t(
            cancelled
              ? 'historyBackupProgressCancelling'
              : exporting
                ? 'historyBackupProgressCancelExport'
                : 'historyBackupProgressCancelImport'
          )}
        </Button>
      }
    >
      <p className={styles.hint}>
        {t(exporting ? 'historyBackupProgressExportHint' : 'historyBackupProgressImportHint')}
      </p>
      <div
        className={styles.track}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent === null ? {} : { 'aria-valuenow': percent })}
      >
        <div
          className={clsx(styles.fill, percent === null && styles.indeterminate)}
          style={
            percent === null ? undefined : { width: `${Math.max(3, Math.min(100, percent))}%` }
          }
        />
      </div>
      {/* 百分比变化交给 progressbar 的 aria-valuenow 播报，这里不再叠一遍 aria-live */}
      <p className={styles.label}>
        <span>{label}</span>
        {detail ? <span className={styles.size}>{detail}</span> : null}
      </p>
    </Modal>
  )
}
