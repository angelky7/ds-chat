import { translate, type TranslationKey } from '../../../i18n/index.js'

/** 导入导出失败的原因，key 对应界面提示文案。 */
export class BackupError extends Error {
  constructor(readonly key: TranslationKey) {
    super(translate(key))
    this.name = 'BackupError'
  }
}

export const fail = (key: TranslationKey): never => {
  throw new BackupError(key)
}

/**
 * 用户在备份进度弹窗里主动取消（导入或导出）。
 * 不是失败：调用方按中性提示处理，导入的暂存会被清空，本地数据不受影响。
 */
export class BackupCancelledError extends Error {
  constructor() {
    super('backup cancelled')
    this.name = 'BackupCancelledError'
  }
}
