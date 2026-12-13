import type { WebContents } from 'electron';

import { IPC_CHANNELS } from '../../../bridge/channels';
import type {
  CloudAuthArgs,
  CloudBackupWorkArgs,
  CloudBackupFileArgs,
  CloudProviderArgs
} from '../../../bridge/cloud-sync';
import {
  CloudAuthArgsValidator,
  CloudBackupWorkArgsValidator,
  CloudBackupFileArgsValidator,
  CloudDiscardDownloadArgsValidator,
  CloudNoArgsValidator,
  CloudProviderArgsValidator
} from '../../../bridge/schemas/cloud-sync';
import { handleValidatedIpc } from '../../infra/security/validated-ipc';
import type { CloudBackups, DownloadOwner } from './backups';
import type { CloudSyncService } from './service';

function ownerFor(sender: WebContents): DownloadOwner {
  return {
    isDestroyed: () => sender.isDestroyed(),
    onDispose: listener => {
      let active = true;
      const cleanup = () => {
        if (!active) return;
        active = false;
        sender.off('destroyed', onEnded);
        sender.off('render-process-gone', onEnded);
        sender.off('did-start-navigation', onNavigate);
      };
      const onEnded = () => {
        cleanup();
        listener();
      };
      const onNavigate = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
        if (isMainFrame && !isInPlace) onEnded();
      };
      sender.once('destroyed', onEnded);
      sender.once('render-process-gone', onEnded);
      sender.on('did-start-navigation', onNavigate);
      return cleanup;
    }
  };
}

export function registerCloudSyncIpc(service: CloudSyncService, backups: CloudBackups) {
  handleValidatedIpc(IPC_CHANNELS.cloudSync.getState, CloudNoArgsValidator, () => service.getState());
  handleValidatedIpc(IPC_CHANNELS.cloudSync.beginAuth, CloudAuthArgsValidator, (_event, args: CloudAuthArgs) =>
    service.beginAuth(args.provider, args.allowPlaintext)
  );
  handleValidatedIpc(
    IPC_CHANNELS.cloudSync.encryptAccount,
    CloudProviderArgsValidator,
    (_event, args: CloudProviderArgs) => service.encryptAccount(args.provider)
  );
  handleValidatedIpc(IPC_CHANNELS.cloudSync.cancelAuth, CloudNoArgsValidator, () => service.cancelAuth());
  handleValidatedIpc(IPC_CHANNELS.cloudSync.signOut, CloudProviderArgsValidator, (_event, args: CloudProviderArgs) =>
    service.signOut(args.provider)
  );
  handleValidatedIpc(
    IPC_CHANNELS.cloudSync.backupWork,
    CloudBackupWorkArgsValidator,
    (event, args: CloudBackupWorkArgs) =>
      backups.backupWork(args, progress => {
        if (!event.sender.isDestroyed()) event.sender.send(IPC_CHANNELS.cloudSync.backupProgress, progress);
      })
  );
  handleValidatedIpc(
    IPC_CHANNELS.cloudSync.listBackups,
    CloudProviderArgsValidator,
    (_event, args: CloudProviderArgs) => service.listBackups(args.provider)
  );
  handleValidatedIpc(
    IPC_CHANNELS.cloudSync.downloadBackup,
    CloudBackupFileArgsValidator,
    (event, args: CloudBackupFileArgs) => backups.downloadBackup(args, ownerFor(event.sender))
  );
  handleValidatedIpc(
    IPC_CHANNELS.cloudSync.deleteBackup,
    CloudBackupFileArgsValidator,
    (_event, args: CloudBackupFileArgs) => service.deleteBackup(args.provider, args.fileId)
  );
  handleValidatedIpc(
    IPC_CHANNELS.cloudSync.discardDownload,
    CloudDiscardDownloadArgsValidator,
    (_event, path: string) => backups.discardDownload(path)
  );
}
