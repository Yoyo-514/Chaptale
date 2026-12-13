import path from 'node:path';

import { DataDirectory } from '../core/data-directory';
import { SettingsService } from '../core/settings/service';
import { readBackupReceipts } from '../features/backup/scheduled';
import { createCloudProviderAdapters } from '../features/cloud-sync/providers/registry';
import { CloudSyncService } from '../features/cloud-sync/service';
import { CloudSyncStore } from '../features/cloud-sync/store';
import { openExternalUrl } from '../infra/electron/external-link';
import { createSafeStorageCipher } from '../infra/electron/safe-storage';
import { TokenVault } from '../infra/security/token-vault';

export type AppContext = {
  settingsService: SettingsService;
  dataDirectory: DataDirectory;
  cloudSyncService: CloudSyncService;
};

export function createAppContext(): AppContext {
  const settingsService = new SettingsService();
  const dataDirectory = new DataDirectory(settingsService);
  // 网盘凭据单独存放，由 TokenVault 按系统加密能力与本次授权选择保存。
  const cloudSyncService = new CloudSyncService({
    adapters: createCloudProviderAdapters(),
    store: new CloudSyncStore(
      new TokenVault(createSafeStorageCipher()),
      path.join(settingsService.rootDir, 'agent', 'cloud-sync.json')
    ),
    readBackupReceipts: async account => readBackupReceipts(await dataDirectory.resolve(), account),
    openExternal: openExternalUrl
  });
  return { settingsService, dataDirectory, cloudSyncService };
}
