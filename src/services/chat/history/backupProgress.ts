import { create } from 'zustand'

/** 备份操作：导入（用备份替换本机数据）与导出（打包本机数据） */
export type BackupOperation = 'import' | 'export'

/**
 * 备份进度阶段：
 * - `checking`：只导入有，读 ZIP 目录与 manifest，通常一瞬；
 * - `reading`：导入时逐条解压解析，导出时逐个会话生成 JSON；
 * - `writing`：导入时把暂存搬进正式存储，导出时打包 ZIP。
 */
export type BackupStage = 'checking' | 'reading' | 'writing'

/** 进度单位：导入读取阶段按字节，其余阶段按条目数 */
export type ProgressUnit = 'bytes' | 'items'

/** 备份流程向界面汇报进度用的回调；实现方在设置页，history 层保持与 UI 无关。 */
export type ProgressHandlers = {
  onProgress?: (done: number, total: number, unit: ProgressUnit) => void
  onStage?: (stage: BackupStage) => void
  /** 用户点了取消：循环在条目边界收手，不会提交 */
  shouldCancel?: () => boolean
}

type BackupProgressState = {
  /** null 表示没有正在进行的备份操作 */
  operation: BackupOperation | null
  stage: BackupStage
  done: number
  total: number
  unit: ProgressUnit
  /** 用户已点过取消，按钮进入「正在取消」并禁用 */
  cancelled: boolean
}

const IDLE: BackupProgressState = {
  operation: null,
  stage: 'checking',
  done: 0,
  total: 0,
  unit: 'bytes',
  cancelled: false,
}

export const useBackupProgress = create<BackupProgressState>(() => IDLE)

/** 只保留整数百分比变化：解压与打包回调很密，逐次提交会让 React 反复重渲染。 */
let reportedPercent = -1
let reportedUnit: ProgressUnit = 'bytes'

export const beginBackupProgress = (operation: BackupOperation) => {
  reportedPercent = -1
  reportedUnit = 'bytes'
  // 导出没有「检查文件」这一步：动态 import 与读取列表都归到读取阶段。
  useBackupProgress.setState({
    ...IDLE,
    operation,
    stage: operation === 'export' ? 'reading' : 'checking',
  })
}

export const endBackupProgress = () => {
  reportedPercent = -1
  reportedUnit = 'bytes'
  useBackupProgress.setState(IDLE)
}

/**
 * 切阶段时把数字清零：上一阶段的「100% · 24 MB」不能挂在新阶段上，
 * 新阶段的第一个进度到来之前应当是不确定态，而不是继承旧值。
 */
export const setBackupStage = (stage: BackupStage) => {
  reportedPercent = -1
  reportedUnit = 'items'
  useBackupProgress.setState({ stage, done: 0, total: 0, unit: 'items' })
}

export const requestCancelBackup = () => useBackupProgress.setState({ cancelled: true })

/** 交给备份流程的取消检查：返回 true 时循环抛 BackupCancelledError。 */
export const backupCancelRequested = (): boolean => useBackupProgress.getState().cancelled

export const reportBackupProgress = (done: number, total: number, unit: ProgressUnit) => {
  const percent = total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : -1
  if (percent === reportedPercent && unit === reportedUnit) {
    return
  }
  reportedPercent = percent
  reportedUnit = unit
  useBackupProgress.setState({ done, total, unit })
}

/** 导入与导出共用同一套回调，具体操作由 beginBackupProgress 决定。 */
export const progressHandlers: ProgressHandlers = {
  onProgress: reportBackupProgress,
  onStage: setBackupStage,
  shouldCancel: backupCancelRequested,
}
