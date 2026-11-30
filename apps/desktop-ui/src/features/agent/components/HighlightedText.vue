<script setup lang="ts">
import { computed } from 'vue';

import { termPattern } from '@chaptale/creation/text';

const props = defineProps<{ text: string; terms: readonly string[] }>();

/** 按搜索规则切成普通文字与命中片段。 */
const parts = computed(() => {
  if (!props.terms.length) return [{ text: props.text, hit: false }];
  const result: { text: string; hit: boolean }[] = [];
  let last = 0;
  for (const match of props.text.matchAll(termPattern(props.terms))) {
    if (match.index > last) result.push({ text: props.text.slice(last, match.index), hit: false });
    result.push({ text: match[0], hit: true });
    last = match.index + match[0].length;
  }
  if (last < props.text.length) result.push({ text: props.text.slice(last), hit: false });
  return result;
});
</script>

<template>
  <span
    ><template v-for="(part, index) in parts" :key="index"
      ><mark v-if="part.hit" class="search-hit">{{ part.text }}</mark
      ><template v-else>{{ part.text }}</template></template
    ></span
  >
</template>
