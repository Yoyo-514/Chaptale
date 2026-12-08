import { App } from '@capacitor/app';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { onUnmounted, watch, type WatchSource } from 'vue';

export type BackHandler = () => boolean;

const stack: BackHandler[] = [];
let initialized = false;
let backHandle: PluginListenerHandle | null = null;

function dispatchBack(): boolean {
  for (let index = stack.length - 1; index >= 0; index--) {
    if (stack[index]!()) return true;
  }
  return false;
}

/** 接管 Android 系统返回键/侧滑返回：有弹层或覆盖页时逐层关闭，主页时切到后台保护编辑态。 */
export async function initBackNavigation(): Promise<void> {
  if (initialized) return;
  initialized = true;
  if (!Capacitor.isNativePlatform()) return;

  backHandle = await App.addListener('backButton', () => {
    if (dispatchBack()) return;
    void App.minimizeApp();
  });
}

export function registerBackHandler(handler: BackHandler): () => void {
  stack.push(handler);
  return () => {
    const index = stack.lastIndexOf(handler);
    if (index >= 0) stack.splice(index, 1);
  };
}

/** 当活跃条件为真时自动入栈，关闭或卸载时自动出栈。 */
export function useBackHandler(active: WatchSource<boolean>, onBack: () => void): void {
  let unregister: (() => void) | null = null;

  const stop = watch(
    active,
    isActive => {
      if (isActive && !unregister) {
        unregister = registerBackHandler(() => {
          onBack();
          return true;
        });
      } else if (!isActive && unregister) {
        unregister();
        unregister = null;
      }
    },
    { immediate: true }
  );

  onUnmounted(() => {
    stop();
    unregister?.();
    unregister = null;
  });
}

/** 仅用于单元测试触发一次返回动作。 */
export function triggerBackForTest(): boolean {
  return dispatchBack();
}

export async function disposeBackForTest(): Promise<void> {
  await backHandle?.remove();
  backHandle = null;
  stack.length = 0;
  initialized = false;
}
