import { defaultRangeExtractor, elementScroll, useVirtualizer, type VirtualItem } from '@tanstack/vue-virtual';
import { computed, nextTick, onBeforeUnmount, onUpdated, reactive, ref, watch, type Ref } from 'vue';

import { centeringDelta, isFullyVisible } from '@/utils/reveal';

import type { TranscriptItem } from './transcript';

const rowGap = 4;
const bottomTolerance = 2;
/** 定位后行渲染、测量完之前目标还会移动；连续这么多帧不用再滚才算到位。 */
const settledFrames = 2;
/** 定位校正最多持续的帧数（约一秒），行高迟迟不稳时停在当时的位置。 */
const settleLimit = 60;

type ReadingAnchor = { key: string; offset: number };
/** 要定位的行，以及行里要滚到视口中间的位置；point 找不到时用整行。 */
type RevealTarget = { key: string; point: (row: HTMLElement) => DOMRect | undefined };

export function createTranscriptMemory() {
  return {
    expanded: reactive(new Set<string>()),
    drafts: reactive(new Map<string, string>()),
    following: true,
    anchor: undefined as ReadingAnchor | undefined,
    measurements: [] as VirtualItem[]
  };
}

export type TranscriptMemory = ReturnType<typeof createTranscriptMemory>;

type TranscriptViewportOptions = {
  viewport: HTMLElement | undefined;
  visible: boolean;
  memory: TranscriptMemory;
};

export function useTranscriptViewport(
  props: TranscriptViewportOptions,
  content: Readonly<Ref<HTMLElement | null>>,
  lane: Readonly<Ref<HTMLElement | null>>,
  items: Readonly<Ref<TranscriptItem[]>>,
  liveStart: Readonly<Ref<number>>,
  outgoingCount: () => number
) {
  const margin = ref(0);
  const viewport = computed(() => (props.visible ? props.viewport : undefined));
  let layoutTop: number | undefined;
  let lastTop = 0;
  /** 视口已挂好，可以滚动到指定的行。 */
  let ready = false;
  /** 等待定位的目标：行还没出现或视口还没就绪时先记下。 */
  let revealing: RevealTarget | undefined;
  /** 定位后校正位置的下一帧。 */
  let settling: number | undefined;

  function writeScroll(element: HTMLElement, write: () => void) {
    const before = element.scrollTop;
    write();
    if (element.scrollTop !== before) layoutTop = element.scrollTop;
  }

  function followBottom() {
    const element = viewport.value;
    if (!element) return;
    // 实际滚动区的末尾包括等待提示、授权卡和底部留白。
    writeScroll(element, () => {
      element.scrollTop = element.scrollHeight;
    });
  }

  const keys = computed<string[]>(previous => {
    const next = items.value.map(item => item.key);
    return previous?.length === next.length && previous.every((key, index) => key === next[index]) ? previous : next;
  });
  const virtualizer = useVirtualizer<HTMLElement, HTMLElement>(
    computed(() => {
      const messageKeys = keys.value;
      const drafts = props.memory.drafts;
      const retained = messageKeys.flatMap((key, index) =>
        index >= liveStart.value || drafts.has(key) ? [index] : []
      );
      return {
        count: messageKeys.length,
        getScrollElement: () => viewport.value ?? null,
        scrollToFn: (offset, options, instance) => {
          const element = instance.scrollElement;
          if (element) writeScroll(element, () => elementScroll(offset, options, instance));
        },
        getItemKey: index => messageKeys[index]!,
        estimateSize: index => {
          const item = items.value[index]!;
          return item.kind === 'summary' || item.kind === 'notice' ? 38 : 44 + 22 * Math.ceil(item.text.length / 45);
        },
        gap: rowGap,
        scrollMargin: margin.value,
        initialMeasurementsCache: props.memory.measurements,
        overscan: 6,
        anchorTo: 'end',
        scrollEndThreshold: bottomTolerance,
        // 行高变化会更新占位高度；把更新放到下一帧，避免它在尺寸通知期间触发新布局。
        useAnimationFrameWithResizeObserver: true,
        // 当前回合与内联编辑始终保留；滚动时它们的焦点和临时输入仍然有效。
        rangeExtractor: range => [...new Set([...defaultRangeExtractor(range), ...retained])].sort((a, b) => a - b)
      };
    })
  );
  const height = computed(() => virtualizer.value.getTotalSize());
  const rows = computed(() => virtualizer.value.getVirtualItems());

  function trackPosition() {
    const element = viewport.value!;
    const top = element.scrollTop;
    const movedByReader = top !== lastTop && top !== layoutTop;
    lastTop = top;
    layoutTop = undefined;
    // 虚拟器测量后的滚动补偿不改变作者的跟随状态。
    if (!movedByReader) return;
    // 作者自己滚动后，不再把定位目标拉回中间。
    stopSettling();
    props.memory.following = element.scrollHeight - top - element.clientHeight <= bottomTolerance;
    rememberAnchor(top);
  }

  function rememberAnchor(top: number) {
    const row = virtualizer.value.getVirtualItemForOffset(top);
    props.memory.anchor = row && { key: String(row.key), offset: top - row.start };
  }

  function restorePosition() {
    const { following, anchor } = props.memory;
    const index = !following && anchor ? keys.value.indexOf(anchor.key) : -1;
    if (index !== -1) {
      const [offset] = virtualizer.value.getOffsetForIndex(index, 'start')!;
      virtualizer.value.scrollToOffset(offset + anchor!.offset, { align: 'start' });
      return;
    }
    props.memory.following = true;
    followBottom();
  }

  /** 开始定位等待中的目标；行还没出现或视口还没就绪时返回 false，稍后再试。 */
  function tryReveal(): boolean {
    const target = ready ? revealing : undefined;
    if (!target || !keys.value.includes(target.key)) return false;
    revealing = undefined;
    // 定位期间不跟随底部；阅读锚点先指向目标行，列表随后变化时回到它附近。
    props.memory.following = false;
    props.memory.anchor = { key: target.key, offset: 0 };
    settle(target);
    return true;
  }

  /**
   * 从下一帧起定位：目标已完整显示时不滚动，否则滚到视口中间。所在行可能还没渲染，渲染后行高还在测量，
   * 目标会跟着移动，所以逐帧校正，直到连续几帧不用再滚、作者自己滚动或换了目标；滚到头还差的距离留着。
   */
  function settle(target: RevealTarget) {
    let frames = 0;
    let still = 0;
    const step = () => {
      settling = undefined;
      const index = keys.value.indexOf(target.key);
      if (index === -1) return;
      const element = viewport.value!;
      const area = element.getBoundingClientRect();
      const row = lane.value?.querySelector<HTMLElement>(`:scope > [data-index="${index}"]`);
      const box = row && (target.point(row) ?? row.getBoundingClientRect());
      const before = element.scrollTop;
      if (frames === 0 && box && isFullyVisible(box, area)) {
        rememberAnchor(before);
        return;
      }
      if (box) {
        const delta = centeringDelta(box, area);
        if (Math.abs(delta) >= 1) {
          writeScroll(element, () => {
            element.scrollTop = before + delta;
          });
        }
      } else if (frames === 0) virtualizer.value.scrollToIndex(index, { align: 'center' });
      still = box && Math.abs(element.scrollTop - before) < 1 ? still + 1 : 0;
      if (still === settledFrames || ++frames === settleLimit) rememberAnchor(element.scrollTop);
      else settling = requestAnimationFrame(step);
    };
    settling = requestAnimationFrame(step);
  }

  function stopSettling() {
    if (settling !== undefined) cancelAnimationFrame(settling);
    settling = undefined;
  }

  watch(
    [viewport, content],
    async ([element, root], _, onCleanup) => {
      if (!element || !root) return;
      const updateMargin = () => {
        const list = lane.value;
        if (list) {
          margin.value =
            list.getBoundingClientRect().top -
            element.getBoundingClientRect().top +
            element.scrollTop -
            element.clientTop;
        }
      };
      let frame: number | undefined;
      const observer = new ResizeObserver(() => {
        if (frame !== undefined) return;
        frame = requestAnimationFrame(() => {
          frame = undefined;
          updateMargin();
          if (props.memory.following) followBottom();
        });
      });
      onCleanup(() => {
        observer.disconnect();
        if (frame !== undefined) cancelAnimationFrame(frame);
        element.removeEventListener('scroll', trackPosition, true);
        stopSettling();
        layoutTop = undefined;
        ready = false;
      });
      updateMargin();
      await nextTick();
      if (viewport.value !== element || content.value !== root) return;
      ready = true;
      if (!tryReveal()) restorePosition();
      lastTop = element.scrollTop;
      // 在虚拟器的滚动监听器执行位置补偿前记录原始滚动。
      element.addEventListener('scroll', trackPosition, { passive: true, capture: true });
      observer.observe(element);
      observer.observe(root);
    },
    { flush: 'post' }
  );

  watch(
    keys,
    (next, previous) => {
      if (!viewport.value || tryReveal()) return;
      const anchor = props.memory.anchor;
      if (props.memory.following) followBottom();
      else if (anchor) {
        const previousIndex = previous.indexOf(anchor.key);
        const index = next.indexOf(anchor.key);
        if (index === previousIndex) return;
        const persistedKey = next[previousIndex];
        // 流式消息落盘会取得原生 ID；它还是作者正在读的同一行。
        if (index === -1 && !anchor.key.startsWith('entry:') && persistedKey?.startsWith('entry:')) {
          props.memory.anchor = { ...anchor, key: persistedKey };
        }
        restorePosition();
      }
    },
    { flush: 'post' }
  );

  watch(
    outgoingCount,
    (count, previous) => {
      if (count <= previous) return;
      props.memory.following = true;
      followBottom();
    },
    { flush: 'post' }
  );

  // 切回时用已测过的行高恢复阅读锚点，缓存只含尺寸与键。
  onBeforeUnmount(() => {
    props.memory.measurements = virtualizer.value.takeSnapshot();
  });
  // Vue 先清 ref 再卸下节点；在更新完成后让测量缓存释放已经离开 DOM 的行。
  onUpdated(() => virtualizer.value.measureElement(null));

  return {
    height,
    rows,
    margin,
    measure: (element: HTMLElement | null) => {
      if (element) virtualizer.value.measureElement(element);
    },
    /**
     * 定位到一行里的某处（point 给出位置，找不到时用整行）：已完整显示时不动，否则滚到视口中间；
     * 之后不再跟随底部。行还没出现时等它出现。
     */
    reveal: (key: string, point: RevealTarget['point']) => {
      stopSettling();
      revealing = { key, point };
      tryReveal();
    }
  };
}
