/** 屏幕上的一段纵向范围；DOMRect 与 CodeMirror 的坐标都满足。 */
type Span = { top: number; bottom: number };

/** 目标完整落在可视区里。 */
export function isFullyVisible(target: Span, area: Span): boolean {
  return target.top >= area.top && target.bottom <= area.bottom;
}

/** 目标移到可视区中间还要滚动的距离；目标比可视区高时改为顶端对齐。 */
export function centeringDelta(target: Span, area: Span): number {
  return target.bottom - target.top > area.bottom - area.top
    ? target.top - area.top
    : (target.top + target.bottom - area.top - area.bottom) / 2;
}

/**
 * 定位查找、搜索结果时的滚动：目标已完整显示时不动，否则滚到最近滚动区的中间，
 * 屏幕外的目标出现在视线中央，屏幕内的不打乱作者正在看的位置。
 */
export function revealCentered(element: Element): void {
  for (let scroller = element.parentElement; scroller; scroller = scroller.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(scroller).overflowY) || scroller.scrollHeight <= scroller.clientHeight) {
      continue;
    }
    const area = scroller.getBoundingClientRect();
    const target = element.getBoundingClientRect();
    if (!isFullyVisible(target, area)) scroller.scrollTop += centeringDelta(target, area);
    return;
  }
}
