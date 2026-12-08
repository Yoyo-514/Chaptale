import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { Keyboard } from '@capacitor/keyboard';
import { readonly, ref } from 'vue';

const keyboardOpen = ref(false);
const keyboardHeight = ref(0);

let initialized = false;
let handles: PluginListenerHandle[] = [];

function syncState(open: boolean, height: number) {
  keyboardOpen.value = open;
  keyboardHeight.value = open ? Math.max(0, Math.round(height)) : 0;
  document.documentElement.dataset.keyboardOpen = open ? 'true' : 'false';
  document.documentElement.style.setProperty('--keyboard-height', `${keyboardHeight.value}px`);
}

/** 绑定 Capacitor Keyboard 监听，统一向界面提供软键盘显隐与高度状态。 */
export async function initKeyboard(): Promise<void> {
  if (initialized) return;
  initialized = true;
  syncState(false, 0);

  if (!Capacitor.isNativePlatform()) return;

  const [willShow, didShow, willHide, didHide] = await Promise.all([
    Keyboard.addListener('keyboardWillShow', info => syncState(true, info.keyboardHeight)),
    Keyboard.addListener('keyboardDidShow', info => syncState(true, info.keyboardHeight)),
    Keyboard.addListener('keyboardWillHide', () => syncState(false, 0)),
    Keyboard.addListener('keyboardDidHide', () => syncState(false, 0))
  ]);
  handles = [willShow, didShow, willHide, didHide];
}

export async function hideKeyboard(): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    await Keyboard.hide();
    return;
  }
  const active = document.activeElement;
  if (active instanceof HTMLElement) active.blur();
  syncState(false, 0);
}

export function useKeyboard() {
  return {
    open: readonly(keyboardOpen),
    height: readonly(keyboardHeight),
    hide: hideKeyboard
  };
}

/** 仅用于单元测试模拟软键盘弹起与收起。 */
export function setKeyboardStateForTest(open: boolean, height = open ? 280 : 0): void {
  syncState(open, height);
}

export async function disposeKeyboardForTest(): Promise<void> {
  for (const handle of handles.splice(0)) {
    await handle.remove();
  }
  initialized = false;
  syncState(false, 0);
}
