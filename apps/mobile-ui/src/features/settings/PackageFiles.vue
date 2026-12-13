<script setup lang="ts">
import { computed } from 'vue';

import type { WorkPackageFile, WorkFileInventory, WorkFileSelection } from '@chaptale/creation/contracts';

const props = defineProps<{
  inventory: WorkFileInventory;
  local?: WorkPackageFile[];
  reusable?: string[];
  exporting?: boolean;
}>();
const selection = defineModel<WorkFileSelection>({ required: true });
const lists = computed(() =>
  [
    { field: 'include' as const, title: '未关联文件', items: props.inventory.unlinked },
    { field: 'local' as const, title: '本机未关联文件', items: props.local ?? [] }
  ]
    .filter(list => list.items.length)
    .map(list => ({
      ...list,
      groups: [
        { title: '资料文件', items: list.items.filter(item => item.kind === 'resource') },
        { title: '会话附件', items: list.items.filter(item => item.kind === 'attachment') }
      ].filter(group => group.items.length)
    }))
);
function state(field: keyof WorkFileSelection, items: WorkPackageFile[]): boolean | 'indeterminate' {
  const count = items.filter(item => selection.value[field].includes(item.key)).length;
  return count === items.length ? true : count ? 'indeterminate' : false;
}
function toggle(field: keyof WorkFileSelection, items: WorkPackageFile[]) {
  const keys = new Set(selection.value[field]);
  const all = state(field, items) === true;
  for (const item of items)
    if (all) keys.delete(item.key);
    else keys.add(item.key);
  selection.value = { ...selection.value, [field]: [...keys] };
}
function size(bytes: number) {
  return bytes < 1024
    ? bytes + ' B'
    : bytes < 1048576
      ? (bytes / 1024).toFixed(1) + ' KB'
      : (bytes / 1048576).toFixed(1) + ' MB';
}
</script>
<template>
  <div class="package-files">
    <section v-if="inventory.damaged.length">
      <strong>会话历史损坏（{{ inventory.damaged.length }}）</strong>
      <p>保留原始历史和该会话的附件。附件归属无法完整核对。</p>
      <div v-for="name in inventory.damaged" :key="name">{{ name }}</div>
    </section>
    <section v-if="inventory.missing.length">
      <strong>缺失文件（{{ inventory.missing.length }}）</strong>
      <p>{{ exporting ? '作品包将缺少以下文件。' : '对应条目和消息会保留。' }}</p>
      <div v-for="item in inventory.missing" :key="item.key" class="file-row">
        <label v-if="reusable?.includes(item.key)"
          ><input
            type="checkbox"
            :aria-label="'沿用本机 ' + item.name"
            :checked="state('reuse', [item]) === true"
            :indeterminate="state('reuse', [item]) === 'indeterminate'"
            @change="toggle('reuse', [item])"
          />沿用本机</label
        >
        <span>{{ item.trashed ? '回收站 · ' : item.kind === 'attachment' ? '会话附件 · ' : '' }}{{ item.name }}</span>
      </div>
    </section>
    <section v-for="list in lists" :key="list.field">
      <strong>{{ list.title }}（{{ list.items.length }}）</strong>
      <p v-if="list.field === 'local'">
        勾选后加入新作品的「未关联文件」。其余文件随原作品进入导入前快照，下次覆盖时快照将被替换。
      </p>
      <p v-else-if="exporting">这些文件没有对应的资料条目或会话消息，仅打包勾选的文件。</p>
      <p v-else>勾选后作为普通资料加入「未关联文件」。未勾选的文件将跳过，原包保持原样。</p>
      <label
        ><input
          type="checkbox"
          :aria-label="'全选'"
          :checked="state(list.field, list.items) === true"
          :indeterminate="state(list.field, list.items) === 'indeterminate'"
          @change="toggle(list.field, list.items)"
        />全选 <small>已选 {{ selection[list.field].length }} / {{ list.items.length }}</small></label
      >
      <div v-for="group in list.groups" :key="group.title">
        <label class="group"
          ><input
            type="checkbox"
            :aria-label="group.title"
            :checked="state(list.field, group.items) === true"
            :indeterminate="state(list.field, group.items) === 'indeterminate'"
            @change="toggle(list.field, group.items)"
          />{{ group.title }}</label
        >
        <label v-for="item in group.items" :key="item.key" class="file">
          <input
            type="checkbox"
            :aria-label="item.name"
            :checked="state(list.field, [item]) === true"
            :indeterminate="state(list.field, [item]) === 'indeterminate'"
            @change="toggle(list.field, [item])"
          />
          <span>{{ item.name }}</span><small v-if="item.size !== undefined">{{ size(item.size) }}</small>
        </label>
      </div>
    </section>
  </div>
</template>
<style scoped>
.package-files {
  font-size: 14px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
section {
  margin-top: 14px;
}
label,
.file-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
}
label {
  cursor: pointer;
}
label span {
  min-width: 0;
}
.file {
  padding-left: 20px;
}
.group {
  margin-top: 5px;
  font-weight: 500;
}
.file-row label,
small {
  flex-shrink: 0;
}
small {
  margin-left: auto;
}
p,
small {
  color: var(--muted-foreground);
  font-size: 13px;
}
p {
  margin: 4px 0 8px;
}
input {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  accent-color: var(--primary-solid);
}
</style>
