import { Capacitor, registerPlugin } from '@capacitor/core';

export type PickWorkPackageResult = { cancelled: true } | { cancelled: false; path: string; name: string };
export interface PreparedWorkPackageExport {
  path: string;
  fileName: string;
}
export interface SaveWorkPackageResult {
  cancelled: boolean;
}

export interface WorkPackageBridge {
  pickWorkPackage(): Promise<PickWorkPackageResult>;
  prepareWorkPackageExport(options: { fileName: string }): Promise<PreparedWorkPackageExport>;
  saveExportedWorkPackage(options: { path: string; fileName: string }): Promise<SaveWorkPackageResult>;
  shareWorkPackage(options: { path: string; title: string }): Promise<void>;
  discardTempWorkPackage(options: { path: string }): Promise<void>;
}

const nativeNodeHost = registerPlugin<WorkPackageBridge>('NodeHost');

let bridgeOverride: WorkPackageBridge | null = null;

function ensureNative(): WorkPackageBridge {
  if (!Capacitor.isNativePlatform()) {
    throw new Error('作品包文件选择与导出仅支持在移动端应用内使用');
  }
  return nativeNodeHost;
}

const defaultBridge: WorkPackageBridge = {
  pickWorkPackage: () => ensureNative().pickWorkPackage(),
  prepareWorkPackageExport: options => ensureNative().prepareWorkPackageExport(options),
  saveExportedWorkPackage: options => ensureNative().saveExportedWorkPackage(options),
  shareWorkPackage: options => ensureNative().shareWorkPackage(options),
  discardTempWorkPackage: options => ensureNative().discardTempWorkPackage(options)
};

export function getWorkPackageBridge(): WorkPackageBridge {
  return bridgeOverride ?? defaultBridge;
}

/** 仅用于单元测试注入或清理作品包原生文件桥。 */
export function setWorkPackageBridgeForTest(bridge: WorkPackageBridge | null): void {
  bridgeOverride = bridge;
}
