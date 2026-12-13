<script setup lang="ts">
import { storeToRefs } from 'pinia';
import { PopoverArrow, PopoverClose, PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

import type { HistoryMessageVersion, HistorySearchHit, HistorySearchSession } from '@chaptale/agent-host/protocol';
import { containsAllTerms } from '@chaptale/creation/text';

import { AppBadge } from '@/components/AppBadge';
import { AppButton } from '@/components/AppButton';
import { AppCheckbox } from '@/components/AppCheckbox';
import { AppContextMenu, type AppContextMenuItem } from '@/components/AppContextMenu';
import { AppAlertDialog } from '@/components/AppDialog';
import { AppInput } from '@/components/AppInput';
import { AppScrollArea } from '@/components/AppScrollArea';
import { AppSelect, AppSelectItem } from '@/components/AppSelect';
import { AppTooltip } from '@/components/AppTooltip';
import { requestCreation, useCreationStore } from '@/features/creation';
import { getDesktopApi } from '@/utils/desktop-api';

import { useHistorySearchStore } from '../history-search';
import { type SessionEntry, useAgentStore } from '../store';
import HighlightedText from './HighlightedText.vue';

/** select 在会话里查看；branch 是命中在另一分支，只读查看那条分支。 */
const emit = defineEmits<{ select: []; branch: [] }>();
const agent = useAgentStore();
const creation = useCreationStore();
const search = useHistorySearchStore();
search.enter();
const { query, filter, terms } = storeToRefs(search);
watch([query, filter], () => search.schedule());
const confirming = ref<string>();
const assigning = ref(false);
/** 多选按 VS Code 习惯：Ctrl/⌘ 单击切换，Shift 单击按可见顺序连选，普通单击打开会话。 */
const selected = ref(new Set<string>());
let anchor: string | undefined;
const menuTarget = ref<SessionEntry>();
/** 确认框关闭不清空待删列表：确认按钮会先关闭对话框，再触发删除。 */
const removing = ref<{ id: string; key: string; title: string }[]>([]);
const skippedRunning = ref(false);
const removingPending = ref(0);
const confirmOpen = ref(false);
const workTitles = computed(() => new Map(creation.works.map(work => [work.id, work.title])));
const filters = computed(() => [
  { value: 'all', label: '全部会话', hint: '' },
  { value: 'independent', label: '独立会话', hint: '' },
  ...creation.works.map(work => ({
    value: `work:${work.id}`,
    label: work.title,
    hint: work.id === creation.workId ? '当前作品' : ''
  }))
]);
/** 范围内的会话；有搜索词时只留标题命中或有消息命中的。 */
const rows = computed(() =>
  agent.entries.flatMap(entry => {
    if (filter.value === 'independent' && entry.workId !== null) return [];
    if (filter.value.startsWith('work:') && entry.workId !== filter.value.slice(5)) return [];
    const found = entry.item && search.sessions.get(entry.item.file);
    if (!found && terms.value.length && !containsAllTerms(entry.title, terms.value)) return [];
    return [{ entry, match: found && groupHits(found) }];
  })
);
const visible = computed(() => rows.value.map(row => row.entry));
/** 每个会话先列出的命中条数，其余点“还有 N 条”展开。 */
const collapsedHits = 3;
function groupHits(found: HistorySearchSession) {
  const expanded = search.expanded.has(found.file);
  const hits = expanded ? found.hits : found.hits.slice(0, collapsedHits);
  const groups = new Map<string | undefined, { version?: HistoryMessageVersion; hits: HistorySearchHit[] }>();
  for (const hit of hits) {
    let group = groups.get(hit.versionId);
    if (!group) {
      group = { version: found.versions?.find(version => version.entryId === hit.versionId), hits: [] };
      groups.set(hit.versionId, group);
    }
    group.hits.push(hit);
  }
  return {
    file: found.file,
    hasVersions: Boolean(found.versions?.length),
    groups: [...groups.values()],
    hidden: found.count - hits.length,
    expanded
  };
}
const summary = computed(() => {
  if (!terms.value.length) return '';
  if (search.building) return '正在建立会话索引…';
  if (search.error) return search.error;
  const found = search.result;
  if (!found) return '';
  const total = found.reduce((sum, session) => sum + session.count, 0);
  const listed = found.reduce((sum, session) => sum + session.hits.length, 0);
  if (!total) return '没有消息命中';
  return listed < total ? `${total} 条消息命中，列出前 ${listed} 条` : `${total} 条消息命中`;
});
function owner(entry: SessionEntry) {
  return entry.workId === null ? '独立会话' : (workTitles.value.get(entry.workId) ?? '已删除的作品');
}
/** 标题下一行：只有「全部会话」里归属各不相同，才写作品名；正在生成或只读时写出状态。 */
function details(entry: SessionEntry) {
  const state = entry.live?.running ? '生成中' : entry.live?.readonly ? '只读' : '';
  return [filter.value === 'all' ? owner(entry) : '', state].filter(Boolean).join(' · ');
}
function time(value: string) {
  if (!value) return '新会话';
  const date = new Date(value);
  const today = new Date().toDateString() === date.toDateString();
  return today
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}
function sessionId(entry: SessionEntry) {
  return entry.item?.id ?? entry.live?.sessionId ?? null;
}
onMounted(() => {
  void agent.loadHistory();
  void agent.loadSessionCleanup();
});
function running(entry: SessionEntry) {
  return Boolean(entry.live?.running || entry.live?.compacting);
}
function toggle(entry: SessionEntry) {
  const next = new Set(selected.value);
  if (!next.delete(entry.key)) next.add(entry.key);
  selected.value = next;
  anchor = entry.key;
}
function click(entry: SessionEntry, event: MouseEvent) {
  if (event.ctrlKey || event.metaKey) {
    toggle(entry);
    return;
  }
  if (event.shiftKey && anchor) {
    const keys = visible.value.map(item => item.key);
    const [from, to] = [keys.indexOf(anchor), keys.indexOf(entry.key)].toSorted((a, b) => a - b);
    selected.value = new Set(keys.slice(from, to + 1));
    return;
  }
  selected.value = new Set();
  anchor = entry.key;
  void view(entry);
}
async function view(entry: SessionEntry) {
  if (await agent.view(entry)) emit('select');
}
let locating = 0;
// 离开历史页后才返回的定位不再切换视图。
onUnmounted(() => locating++);
/** 打开会话并定位到命中的消息；消息不在会话当前显示的分支上时，只读查看那条分支，会话本身不变。 */
async function locate(entry: SessionEntry, hit: HistorySearchHit) {
  const version = ++locating;
  if (!(await agent.view(entry)) || version !== locating) return;
  const session = agent.active;
  // 等待打开期间作者又点开了别的会话。
  if (session?.file !== entry.item!.file) return;
  if (session.messages.some(message => message.entryId === hit.entryId)) {
    search.locate(session.id, hit.entryId);
    emit('select');
    return;
  }
  const opened = await agent.perform(async () => {
    const branch = await getDesktopApi().agentHost.request('viewBranch', { file: session.file, entryId: hit.entryId });
    if (version === locating) search.locate(session.id, hit.entryId, branch);
  });
  if (opened && version === locating) emit('branch');
}
/** 操作对象：目标在多选内时作用于全部已选，否则只作用于目标。 */
function targetsOf(entry: SessionEntry) {
  return selected.value.has(entry.key) ? visible.value.filter(item => selected.value.has(item.key)) : [entry];
}
async function askRemove(entries: SessionEntry[]) {
  if (!entries.length) return;
  // 确认期间生成可能结束，删除范围仍以弹窗打开时列出的会话为准。
  const targets = entries.flatMap(entry => {
    const id = sessionId(entry);
    return id && !running(entry) ? [{ id, key: entry.key, title: entry.title }] : [];
  });
  if (!targets.length) {
    agent.error = '会话正在运行，停止后才能删除';
    return;
  }
  await agent.perform(async () => {
    const lists = await Promise.all(targets.map(({ id }) => requestCreation('listReviewItems', { sessionId: id })));
    removingPending.value = lists.flat().reduce((sum, item) => sum + item.count, 0);
    removing.value = targets;
    skippedRunning.value = targets.length !== entries.length;
    confirmOpen.value = true;
  });
}
async function remove() {
  const targets = removing.value;
  if (await agent.deleteSessions(targets.map(target => target.id))) {
    const failed = new Set(agent.deleteFailures.map(failure => failure.sessionId));
    selected.value = new Set(targets.filter(target => failed.has(target.id)).map(target => target.key));
  }
}
/** 只有右键点中会话行时才有菜单；空白处不弹出。 */
const menuItems = computed<AppContextMenuItem[]>(() => {
  const target = menuTarget.value;
  if (!target || !sessionId(target)) return [];
  const count = selected.value.has(target.key) ? selected.value.size : 1;
  return [{ id: 'delete', label: count > 1 ? `删除 ${count} 个会话` : '删除' }];
});
function prepareMenu(event: MouseEvent) {
  const key = (event.target as HTMLElement).closest<HTMLElement>('[data-session-key]')?.dataset.sessionKey;
  menuTarget.value = visible.value.find(item => item.key === key);
}
function selectMenu(id: string) {
  if (id === 'delete' && menuTarget.value) void askRemove(targetsOf(menuTarget.value));
}
function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Delete') return;
  const key = (event.target as HTMLElement).closest<HTMLElement>('[data-session-key]')?.dataset.sessionKey;
  const entry = visible.value.find(item => item.key === key);
  if (entry) void askRemove(targetsOf(entry));
  else if (selected.value.size) void askRemove(visible.value.filter(item => selected.value.has(item.key)));
}
async function assign(entry: SessionEntry) {
  assigning.value = true;
  if (await agent.assign(sessionId(entry)!)) confirming.value = undefined;
  assigning.value = false;
}
</script>

<template>
  <div class="agent-subpage">
    <div class="agent-subpage-toolbar session-history-toolbar">
      <AppInput v-model="query" type="search" placeholder="搜索会话标题和消息" aria-label="搜索会话" />
      <AppSelect v-model="filter" aria-label="会话范围" content-size="md">
        <AppSelectItem v-for="item in filters" :key="item.value" :value="item.value">
          {{ item.label }}
          <template v-if="item.hint" #hint>{{ item.hint }}</template>
        </AppSelectItem>
      </AppSelect>
    </div>
    <p v-if="summary" class="session-search-summary" :role="search.error ? 'alert' : 'status'">{{ summary }}</p>
    <div v-if="selected.size" class="session-selection-bar" role="toolbar" aria-label="已选会话">
      <span class="flex-1">已选 {{ selected.size }} 个</span>
      <AppButton size="xs" variant="ghost" @click="selected = new Set()">取消选择</AppButton>
      <AppButton size="xs" variant="ghost" @click="askRemove(visible.filter(item => selected.has(item.key)))"
        >删除</AppButton
      >
    </div>
    <AppContextMenu :items="menuItems" @prepare="prepareMenu" @select="selectMenu">
      <AppScrollArea
        class="agent-history-scroll"
        viewport-class="agent-history"
        aria-label="会话历史"
        @keydown="onKeydown"
      >
        <div v-if="agent.deleteFailures.length" role="alert" class="session-delete-notice">
          <p v-for="failure in agent.deleteFailures" :key="failure.sessionId">
            未删除“{{ failure.title }}”：{{ failure.message }}
          </p>
        </div>
        <div v-if="agent.sessionCleanup.length" class="session-delete-notice">
          <div role="alert">
            会话已删除，以下目录还没移入回收站：
            <p v-for="item in agent.sessionCleanup" :key="item.path">
              {{ item.path }}<template v-if="item.message">（{{ item.message }}）</template>
            </p>
          </div>
          <AppButton size="xs" variant="ghost" :disabled="agent.cleaningSessions" @click="agent.retrySessionCleanup">
            {{ agent.cleaningSessions ? '正在清理…' : '重试清理' }}
          </AppButton>
        </div>
        <div v-for="{ entry, match } in rows" :key="entry.key">
          <div
            class="session-history-head"
            :class="{ 'is-selected': selected.has(entry.key), 'is-selecting': selected.size > 0 }"
            :data-session-key="entry.key"
          >
            <span class="session-check">
              <AppCheckbox
                v-if="sessionId(entry)"
                size="sm"
                :model-value="selected.has(entry.key)"
                :aria-label="`选择${entry.title}`"
                @update:model-value="toggle(entry)"
              />
            </span>
            <button
              type="button"
              class="session-history-link"
              :aria-current="entry.live && entry.live.id === agent.activeId ? 'page' : undefined"
              :aria-selected="selected.size ? selected.has(entry.key) : undefined"
              @click="click(entry, $event)"
            >
              <span class="session-history-line">
                <HighlightedText class="session-history-title" :text="entry.title" :terms="terms" />
                <time v-if="entry.modified" class="session-history-time" :datetime="entry.modified">{{
                  time(entry.modified)
                }}</time>
                <span v-else class="session-history-time">{{ time(entry.modified) }}</span>
              </span>
              <span v-if="details(entry)" class="session-history-meta">{{ details(entry) }}</span>
            </button>
            <PopoverRoot
              v-if="creation.work && entry.workId === null && entry.item"
              :open="confirming === entry.key"
              @update:open="
                open => {
                  if (!open && !assigning) agent.error = '';
                  confirming = open ? entry.key : assigning ? confirming : undefined;
                }
              "
            >
              <PopoverTrigger as-child>
                <AppButton variant="ghost" size="xs" :aria-label="`将${entry.title}归入当前作品`">归入</AppButton>
              </PopoverTrigger>
              <PopoverPortal>
                <PopoverContent class="session-assign-popover" side="bottom" align="end" :side-offset="4">
                  <p>归入《{{ creation.work.title }}》后不能改回。</p>
                  <p v-if="agent.error" role="alert" class="agent-error">{{ agent.error }}</p>
                  <div class="session-assign-actions">
                    <PopoverClose as-child><AppButton size="xs" :disabled="assigning">取消</AppButton></PopoverClose>
                    <AppButton size="xs" variant="primary" :disabled="assigning" @click="assign(entry)">{{
                      assigning ? '归入中…' : '归入'
                    }}</AppButton>
                  </div>
                  <PopoverArrow class="session-assign-arrow" />
                </PopoverContent>
              </PopoverPortal>
            </PopoverRoot>
            <AppTooltip v-if="sessionId(entry)" :text="running(entry) ? '运行中，停止后才能删除' : '删除会话'">
              <AppButton
                variant="ghost"
                size="xs"
                class="session-delete"
                :disabled="running(entry)"
                :aria-label="`删除${entry.title}`"
                @click="askRemove(targetsOf(entry))"
                ><span class="i-mingcute-delete-2-line size-3.5" aria-hidden="true"
              /></AppButton>
            </AppTooltip>
          </div>
          <ul v-if="match" class="session-hits" :aria-label="`${entry.title}中的命中消息`">
            <li v-for="group in match.groups" :key="group.version?.entryId ?? ''">
              <div v-if="group.version" class="session-hit-group">
                <span>消息版本 {{ group.version.index }}/{{ group.version.total }}</span>
                <AppBadge v-if="group.version.current">当前</AppBadge>
                <span class="truncate" :title="group.version.text">{{ group.version.text }}</span>
              </div>
              <div v-else-if="match.hasVersions" class="session-hit-group">共同历史</div>
              <button
                v-for="hit in group.hits"
                :key="hit.entryId"
                type="button"
                class="session-hit"
                @click="locate(entry, hit)"
              >
                <span class="session-hit-role">{{ hit.role === 'assistant' ? 'Agent' : '作者' }}</span>
                <span class="session-hit-text">
                  <AppBadge v-if="hit.inSelection" class="session-hit-badge">选区</AppBadge>
                  <AppBadge v-if="hit.inMeta" class="session-hit-badge">引用/附件</AppBadge>
                  <HighlightedText :text="hit.snippet" :terms="terms" />
                </span>
              </button>
            </li>
            <li v-if="match.hidden">
              <button v-if="!match.expanded" type="button" class="session-hit-more" @click="search.expand(match.file)">
                还有 {{ match.hidden }} 条
              </button>
              <span v-else class="session-hit-more">另有 {{ match.hidden }} 条未列出</span>
            </li>
          </ul>
        </div>
        <p v-if="!visible.length" class="agent-empty-small">
          {{ terms.length ? '没有匹配的会话。' : '这里还没有会话。' }}
        </p>
      </AppScrollArea>
    </AppContextMenu>
    <AppAlertDialog
      v-model:open="confirmOpen"
      :title="removing.length > 1 ? `删除 ${removing.length} 个会话？` : `删除“${removing[0]?.title}”？`"
      confirm-label="删除"
      @confirm="remove"
    >
      <template #description>
        会话记录会移入系统回收站。<template v-if="skippedRunning">正在运行的会话会保留。</template
        ><template v-if="removingPending">这些会话还有 {{ removingPending }} 处待审修改，将一并拒绝。</template>
      </template>
    </AppAlertDialog>
  </div>
</template>

<style scoped>
.session-history-toolbar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 132px);
  gap: 6px;
}
.session-search-summary {
  margin: 0;
  padding: 2px 16px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
.session-delete-notice {
  margin: 4px 8px 8px;
  overflow-wrap: anywhere;
  font-size: var(--ui-caption-size);
  user-select: text;
}
.session-delete-notice p {
  margin: 4px 0;
  color: var(--destructive);
}
.session-history-head {
  display: flex;
  align-items: center;
  gap: 4px;
  border-radius: var(--radius-control);
}
.session-history-head.is-selected {
  background: var(--accent);
}
/* 复选框占固定一列，与搜索框左缘对齐；没有复选框的会话标题也不错位。 */
.session-check {
  display: flex;
  width: 16px;
  flex-shrink: 0;
  margin-left: 8px;
}
/* 悬停或聚焦会话行时才显示复选框与删除；已有选择时复选框常显。 */
.session-history-head:not(:hover, :focus-within, .is-selecting) .session-check,
.session-history-head:not(:hover, :focus-within) .session-delete {
  opacity: 0;
}
.session-history-link {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border: 0;
  border-radius: var(--radius-control-sm);
  background: transparent;
  color: var(--foreground);
  font-size: var(--ui-font-size);
  text-align: left;
  cursor: pointer;
}
.session-history-link:hover {
  background: var(--surface-hover);
}
.session-history-link[aria-current='page'] {
  background: var(--secondary);
  color: var(--primary-solid);
}
.session-history-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
}
.session-history-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  font-weight: 500;
  line-height: 20px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.session-history-time,
.session-history-meta {
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
.session-history-time {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.session-history-meta {
  overflow: hidden;
  line-height: 16px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 命中与会话标题左缘对齐：复选框列 8px + 16px，再加 4px 间距。 */
.session-hits {
  display: flex;
  flex-direction: column;
  margin: 0 0 4px;
  padding: 0 0 0 28px;
  list-style: none;
}
.session-hit-group {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px 2px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
  line-height: 18px;
  white-space: nowrap;
}
.session-hit,
.session-hit-more {
  display: flex;
  width: 100%;
  gap: 6px;
  padding: 3px 8px;
  border: 0;
  border-radius: var(--radius-control-sm);
  background: transparent;
  color: var(--foreground);
  font-size: var(--ui-caption-size);
  line-height: 18px;
  text-align: left;
}
.session-hit {
  cursor: pointer;
}
.session-hit:hover,
.session-hit-more:is(button):hover {
  background: var(--surface-hover);
}
/* 角色占固定宽度，摘录都从同一列开始。 */
.session-hit-role {
  flex: 0 0 3em;
  color: var(--muted-foreground);
}
.session-hit-text {
  display: -webkit-box;
  min-width: 0;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow-wrap: anywhere;
}
.session-hit-badge {
  margin-right: 4px;
}
.session-hit-more {
  color: var(--muted-foreground);
}
.session-hit-more:is(button) {
  cursor: pointer;
}
.session-selection-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  color: var(--muted-foreground);
  font-size: var(--ui-caption-size);
}
</style>

<style>
.session-assign-popover {
  z-index: var(--z-popover);
  display: flex;
  width: 220px;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--popover);
  box-shadow: var(--shadow-float);
  color: var(--popover-foreground);
  font-size: var(--ui-font-size);
}
.session-assign-popover p {
  margin: 0;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.session-assign-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}
.session-assign-arrow {
  fill: var(--popover);
}
</style>

<style lang="scss">
.agent-subpage-toolbar {
  flex-shrink: 0;
  padding: 12px 16px 4px;
}
.agent-history-scroll {
  min-height: 0;
  flex: 1;
}
.agent-history {
  box-sizing: border-box;
  padding: 4px 8px 16px;
}
</style>
