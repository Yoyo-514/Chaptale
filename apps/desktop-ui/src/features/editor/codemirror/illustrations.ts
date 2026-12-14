import {
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Line,
  type Transaction
} from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';

import { formatIllustration, parseIllustration, type Illustration } from '@chaptale/creation/text';

/** 插图图片的读取结果；src 为 Object URL，由调用方持有和释放。 */
export type IllustrationImage = { src: string; width: number; height: number } | { error: string };

export interface IllustrationOptions {
  /** Markdown 文稿显示缩略图；TXT 文稿只接收拖放与粘贴，由调用方提示转换格式。 */
  render: boolean;
  /** 同一图片条目多次调用应复用同一个结果。 */
  load: (entryId: string) => Promise<IllustrationImage>;
  /** 已读取完成的结果；有结果时同步建出固定尺寸的部件，编辑器首次测量即得到正确高度。 */
  peek: (entryId: string) => IllustrationImage | undefined;
  /** 拖入或粘贴图片；after 为插入位置所在行的行尾偏移。 */
  drop: (event: DragEvent | ClipboardEvent, after: number) => boolean;
  /** 单击缩略图放大。 */
  preview: (entryId: string) => void;
}

class IllustrationWidget extends WidgetType {
  readonly illustration: Illustration;
  private readonly options: IllustrationOptions;
  constructor(illustration: Illustration, options: IllustrationOptions) {
    super();
    this.illustration = illustration;
    this.options = options;
  }
  override toDOM(view: EditorView) {
    const figure = document.createElement('figure');
    figure.className = 'cm-illustration';
    figure.setAttribute('aria-label', `插图 ${this.illustration.caption}`);
    const frame = figure.appendChild(document.createElement('div'));
    frame.className = 'cm-illustration-frame';
    const image = this.options.peek(this.illustration.entryId);
    if (image) {
      this.render(frame, image);
      return figure;
    }
    // 短文稿的内容区高度固定，编辑器察觉不到部件变高，行号与当前行高亮会错位；
    // 读取完成后重建插图部件，由编辑器重新测量。
    void this.options.load(this.illustration.entryId).then(() => {
      if (figure.isConnected) view.dispatch({ effects: reload.of(this.illustration.entryId) });
    });
    return figure;
  }
  private render(frame: HTMLElement, image: IllustrationImage) {
    if ('src' in image) {
      const img = frame.appendChild(document.createElement('img'));
      // 写入原始尺寸，图片解码前就按比例占好位置。
      img.width = image.width;
      img.height = image.height;
      img.src = image.src;
      img.alt = this.illustration.caption;
      img.addEventListener('click', () => this.options.preview(this.illustration.entryId));
      // 说明只在悬停时叠在图片底部。
      if (this.illustration.caption) {
        const caption = frame.appendChild(document.createElement('span'));
        caption.className = 'cm-illustration-caption';
        caption.textContent = this.illustration.caption;
      }
    } else {
      frame.textContent = this.illustration.caption ? `${image.error}：${this.illustration.caption}` : image.error;
      frame.classList.add('is-missing');
    }
  }
  /** 点击图片打开预览，不移动光标；点击图片以外的区域仍由编辑器处理。 */
  override ignoreEvent(event: Event) {
    return event.target instanceof HTMLImageElement;
  }
}

function thumbnail(illustration: Illustration, options: IllustrationOptions) {
  return Decoration.replace({ widget: new IllustrationWidget(illustration, options), block: true });
}

function addLine(ranges: RangeSetBuilder<Decoration>, line: Line, options: IllustrationOptions) {
  const illustration = parseIllustration(line.text);
  if (illustration) ranges.add(line.from, line.to, thumbnail(illustration, options));
}

/** 按顺序合并旧插图和修改过的行，批量替换也只遍历一次旧插图。 */
function updateLines(all: DecorationSet, transaction: Transaction, options: IllustrationOptions) {
  const ranges = new RangeSetBuilder<Decoration>();
  const doc = transaction.newDoc;
  const previous = all.iter();
  let offset = 0;
  let nextLine = 0;

  function keepBefore(end: number) {
    while (previous.value && previous.to < end) {
      ranges.add(previous.from + offset, previous.to + offset, previous.value);
      previous.next();
    }
  }

  transaction.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    // 行首和行尾也算命中：插入文字或删掉相邻换行，都可能让插图不再独占一行。
    keepBefore(fromA);
    while (previous.value && previous.from <= toA) previous.next();
    offset = toB - toA;

    // 同一行可能有多处修改，只解析一次最终文字。
    nextLine = Math.max(nextLine, fromB);
    while (nextLine <= toB) {
      const line = doc.lineAt(nextLine);
      addLine(ranges, line, options);
      nextLine = line.to + 1;
    }
  });
  keepBefore(transaction.changes.length + 1);
  return ranges.finish();
}

/** 读取完成只替换这张图片的部件；图片缓存整体失效时才重建全部已识别的插图。 */
const reload = StateEffect.define<string | null>();
function refreshImages(all: DecorationSet, entryId: string | null, options: IllustrationOptions) {
  const ranges = new RangeSetBuilder<Decoration>();
  for (const cursor = all.iter(); cursor.value; cursor.next()) {
    const { value, from, to } = cursor;
    const { illustration } = value.spec.widget as IllustrationWidget;
    const updated = entryId === null || illustration.entryId === entryId;
    ranges.add(from, to, updated ? thumbnail(illustration, options) : value);
  }
  return ranges.finish();
}

/** 图片条目进出回收站后重新读取全部插图。 */
export function reloadIllustrations(view: EditorView) {
  view.dispatch({ effects: reload.of(null) });
}

const setDropLine = StateEffect.define<number | null>();
/** 拖放插入线：画在放下后插图所在行之前（即目标段落下沿）。 */
const dropLine = StateField.define<number | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setDropLine)) value = effect.value;
    return value;
  },
  provide: field =>
    EditorView.decorations.from(field, line =>
      line === null ? Decoration.none : Decoration.set([Decoration.line({ class: 'cm-drop-after' }).range(line)])
    )
});

function lineEndAt(view: EditorView, event: DragEvent) {
  const position = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
  return view.state.doc.lineAt(position).to;
}
function acceptsDrop(event: DragEvent) {
  const types = event.dataTransfer?.types ?? [];
  return types.includes('Files') || types.includes('application/chaptale-entry');
}

export function illustrations(options: IllustrationOptions): Extension {
  const decorations = StateField.define<DecorationSet>({
    create(state) {
      const ranges = new RangeSetBuilder<Decoration>();
      for (let i = 1; i <= state.doc.lines; i += 1) addLine(ranges, state.doc.line(i), options);
      return ranges.finish();
    },
    update(all, transaction) {
      if (transaction.docChanged) all = updateLines(all, transaction, options);
      for (const effect of transaction.effects) {
        if (effect.is(reload)) all = refreshImages(all, effect.value, options);
      }
      return all;
    },
    // 保留全部插图位置。选区触及的插图暂时显示原文，光标移开后直接复用原部件。
    provide: field =>
      EditorView.decorations.compute([field, 'selection'], state => {
        let visible = state.field(field);
        for (const { from, to } of state.selection.ranges) {
          visible = visible.update({ filterFrom: from, filterTo: to, filter: () => false });
        }
        return visible;
      })
  });
  return [
    options.render ? decorations : [],
    dropLine,
    EditorView.domEventHandlers({
      dragover(event, view) {
        if (!acceptsDrop(event)) return false;
        event.preventDefault();
        event.dataTransfer!.dropEffect = 'copy';
        const line = view.state.doc.lineAt(lineEndAt(view, event)).from;
        if (view.state.field(dropLine) !== line) view.dispatch({ effects: setDropLine.of(line) });
        return true;
      },
      dragleave(event, view) {
        if (!view.dom.contains(event.relatedTarget as Node | null)) view.dispatch({ effects: setDropLine.of(null) });
        return false;
      },
      drop(event, view) {
        if (!acceptsDrop(event)) return false;
        // 阻止浏览器把文件当作导航或文本插入。
        event.preventDefault();
        view.dispatch({ effects: setDropLine.of(null) });
        return options.drop(event, lineEndAt(view, event));
      },
      paste(event, view) {
        if (![...(event.clipboardData?.files ?? [])].some(file => file.type.startsWith('image/'))) return false;
        event.preventDefault();
        return options.drop(event, view.state.doc.lineAt(view.state.selection.main.head).to);
      }
    })
  ];
}

/**
 * 在 after 所在行之后插入独占一行的插图，光标移到下一行开头，插图随即显示为缩略图；
 * 插图在文末时补一个空行承接光标。返回插图行尾，供连续插入。
 */
export function insertIllustration(view: EditorView, after: number, illustration: Illustration): number {
  const doc = view.state.doc;
  const line = doc.lineAt(Math.min(after, doc.length));
  const text = `${doc.length === 0 ? '' : '\n'}${formatIllustration(illustration)}`;
  const end = line.to + text.length;
  view.dispatch({
    changes: { from: line.to, insert: line.number === doc.lines ? `${text}\n` : text },
    selection: { anchor: end + 1 },
    scrollIntoView: true,
    userEvent: 'input.illustration'
  });
  return end;
}
