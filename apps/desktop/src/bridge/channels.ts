/** Electron 通道由平台桥接持有，业务契约保持跨端可用。 */
export const APPLICATION_HOST_CHANNELS = {
  agent: {
    request: 'agent-host:request',
    event: 'agent-host:event',
    selectSkillSource: 'agent-host:select-skill-source',
    revealSkillPath: 'agent-host:reveal-skill-path',
    selectAttachments: 'agent-host:select-attachments',
    readAttachment: 'agent-host:read-attachment',
    openAttachment: 'agent-host:open-attachment',
    readStagedImage: 'agent-host:read-staged-image',
    openStagedImage: 'agent-host:open-staged-image',
    selectReferenceImages: 'agent-host:select-reference-images'
  },
  creation: {
    request: 'creation:request',
    event: 'creation:event',
    selectPaths: 'creation:select-paths',
    selectPackageSavePath: 'creation:select-package-save-path',
    fileAction: 'creation:file-action',
    readFile: 'creation:read-file',
    addFileData: 'creation:add-file-data'
  },
  disconnected: 'application-host:disconnected'
} as const;

export interface HostChannels {
  request: string;
  event: string;
}

/** Renderer 与主进程共享的平台频道，按业务域分组。 */
export const IPC_CHANNELS = {
  cloudSync: {
    getState: 'cloud-sync:get-state',
    beginAuth: 'cloud-sync:begin-auth',
    encryptAccount: 'cloud-sync:encrypt-account',
    cancelAuth: 'cloud-sync:cancel-auth',
    signOut: 'cloud-sync:sign-out',
    backupWork: 'cloud-sync:backup-work',
    backupProgress: 'cloud-sync:backup-progress',
    listBackups: 'cloud-sync:list-backups',
    downloadBackup: 'cloud-sync:download-backup',
    deleteBackup: 'cloud-sync:delete-backup',
    discardDownload: 'cloud-sync:discard-download'
  },
  scheduledBackup: {
    getState: 'scheduled-backup:get-state',
    update: 'scheduled-backup:update',
    chooseDirectory: 'scheduled-backup:choose-directory',
    openDirectory: 'scheduled-backup:open-directory',
    backupNow: 'scheduled-backup:backup-now',
    pickBackup: 'scheduled-backup:pick-backup',
    event: 'scheduled-backup:event'
  },
  app: {
    getPlatform: 'app:get-platform',
    editCommand: 'app:edit-command',
    copyImage: 'app:copy-image'
  },
  help: {
    getAbout: 'help:get-about',
    reportIssue: 'help:report-issue',
    getUpdateState: 'help:get-update-state',
    checkUpdate: 'help:check-update'
  },
  window: {
    zoom: 'window:zoom',
    minimize: 'window:minimize',
    toggleMaximize: 'window:toggle-maximize',
    close: 'window:close',
    completeClose: 'window:complete-close',
    closeRequested: 'window:close-requested',
    isMaximized: 'window:is-maximized'
  },
  dataDirectory: {
    status: 'data-directory:status',
    open: 'data-directory:open',
    select: 'data-directory:select',
    choose: 'data-directory:choose'
  },
  settings: {
    getState: 'settings:get-state',
    update: 'settings:update',
    openConfigDir: 'settings:open-config-dir'
  }
} as const;
