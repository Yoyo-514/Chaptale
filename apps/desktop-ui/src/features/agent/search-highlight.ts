import { watch, type Ref } from 'vue';

import { termPattern } from '@chaptale/creation/text';

/** 文字块里每处关键词的范围；跨元素断开的关键词（如半个词加粗）不算。 */
function* termRanges(block: Element, pattern: RegExp): Generator<Range> {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    for (const match of text.data.matchAll(pattern)) {
      const range = new Range();
      range.setStart(text, match.index);
      range.setEnd(text, match.index + match[0].length);
      yield range;
    }
  }
}

/**
 * 用 CSS 自定义高亮标出命中消息里的关键词，不改动 DOM，Vue 和 v-html 照常更新。样式见 agent.scss。
 * 命中的消息行带 data-search-hit，正在查看的那条另带 data-search-current；blocks 选出行里要标的文字块。
 * 虚拟列表换行、流式输出改了内容后，下一帧重新标出。
 */
export function useSearchHighlight(
  root: Readonly<Ref<HTMLElement | null>>,
  blocks: string,
  terms: () => readonly string[]
) {
  const selector = `[data-search-hit] :is(${blocks})`;
  watch(
    [root, () => terms().join('\n')],
    ([element], _, onCleanup) => {
      const list = terms();
      if (!element || !list.length) return;
      const pattern = termPattern(list);
      const hits = new Highlight();
      const current = new Highlight();
      let frame: number | undefined;
      const paint = () => {
        frame = undefined;
        hits.clear();
        current.clear();
        for (const block of element.querySelectorAll(selector)) {
          const highlight = block.closest('[data-search-current]') ? current : hits;
          for (const range of termRanges(block, pattern)) highlight.add(range);
        }
      };
      const observer = new MutationObserver(() => {
        frame ??= requestAnimationFrame(paint);
      });
      observer.observe(element, {
        childList: true,
        subtree: true,
        characterData: true,
        attributeFilter: ['data-search-hit', 'data-search-current']
      });
      CSS.highlights.set('search-hit', hits);
      CSS.highlights.set('search-hit-current', current);
      paint();
      onCleanup(() => {
        observer.disconnect();
        if (frame !== undefined) cancelAnimationFrame(frame);
        // 另一个列表可能已经接手同名高亮。
        if (CSS.highlights.get('search-hit') === hits) CSS.highlights.delete('search-hit');
        if (CSS.highlights.get('search-hit-current') === current) CSS.highlights.delete('search-hit-current');
      });
    },
    { immediate: true, flush: 'post' }
  );

  return {
    /** 一行里第一处显示出来的关键词在屏幕上的位置，定位时把它滚到中间；收起的引用块里的不算。 */
    firstMatch(row: Element): DOMRect | undefined {
      const pattern = termPattern(terms());
      for (const block of row.querySelectorAll(blocks)) {
        for (const range of termRanges(block, pattern)) {
          const box = range.getBoundingClientRect();
          if (box.height) return box;
        }
      }
      return undefined;
    }
  };
}
