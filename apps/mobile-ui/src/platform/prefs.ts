import { defineStore } from 'pinia';
import { ref } from 'vue';

export type MobileTheme = 'light' | 'warm' | 'dark';

const STORAGE_KEY = 'chaptale.mobile.prefs.v3';
const MIN_FONT_SIZE = 13;
const MAX_FONT_SIZE = 24;
const DEFAULT_FONT_SIZE = 16;
const MAX_LOGS = 120;

interface StoredPrefs {
  theme: MobileTheme;
  fontSize: number;
  workId: string | null;
  entryId: string | null;
}

function readStoredPrefs(): StoredPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { theme: 'light', fontSize: DEFAULT_FONT_SIZE, workId: null, entryId: null };
    const parsed = JSON.parse(raw) as Partial<StoredPrefs>;
    const theme: MobileTheme =
      parsed.theme === 'light' || parsed.theme === 'warm' || parsed.theme === 'dark' ? parsed.theme : 'light';
    const fontSize =
      typeof parsed.fontSize === 'number' && parsed.fontSize >= MIN_FONT_SIZE && parsed.fontSize <= MAX_FONT_SIZE
        ? Math.round(parsed.fontSize)
        : DEFAULT_FONT_SIZE;
    return {
      theme,
      fontSize,
      workId: typeof parsed.workId === 'string' ? parsed.workId : null,
      entryId: typeof parsed.entryId === 'string' ? parsed.entryId : null
    };
  } catch {
    return { theme: 'light', fontSize: DEFAULT_FONT_SIZE, workId: null, entryId: null };
  }
}

export const usePrefsStore = defineStore('mobile-prefs', () => {
  const initial = readStoredPrefs();
  const theme = ref<MobileTheme>(initial.theme);
  const fontSize = ref<number>(initial.fontSize);
  const lastWorkId = ref<string | null>(initial.workId);
  const lastEntryId = ref<string | null>(initial.entryId);
  const logs = ref<string[]>([]);

  function persist() {
    const next: StoredPrefs = {
      theme: theme.value,
      fontSize: fontSize.value,
      workId: lastWorkId.value,
      entryId: lastEntryId.value
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  }

  function applyTheme() {
    const root = document.documentElement;
    root.classList.remove('theme-light', 'theme-warm', 'dark');
    if (theme.value === 'dark') root.classList.add('dark');
    else if (theme.value === 'warm') root.classList.add('theme-warm');
    else root.classList.add('theme-light');
    root.style.setProperty('--editor-font-size', `${fontSize.value}px`);
  }

  function setTheme(next: MobileTheme) {
    theme.value = next;
    applyTheme();
    persist();
  }

  function setFontSize(next: number) {
    fontSize.value = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(next)));
    applyTheme();
    persist();
  }

  function rememberWork(workId: string | null) {
    if (lastWorkId.value === workId) return;
    lastWorkId.value = workId;
    lastEntryId.value = null;
    persist();
  }

  function rememberEntry(entryId: string | null) {
    if (lastEntryId.value === entryId) return;
    lastEntryId.value = entryId;
    persist();
  }

  function log(message: string) {
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    logs.value = [`[${time}] ${message}`, ...logs.value].slice(0, MAX_LOGS);
  }

  return {
    theme,
    fontSize,
    lastWorkId,
    lastEntryId,
    logs,
    applyTheme,
    setTheme,
    setFontSize,
    rememberWork,
    rememberEntry,
    log
  };
});
