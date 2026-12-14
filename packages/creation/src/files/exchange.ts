import { randomUUID } from 'node:crypto';
import { constants, copyFile, lstat, mkdir, open, readFile, readdir, rm, unlink } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';
import { Type, type TSchema } from 'typebox';
import { Compile } from 'typebox/compile';

import type {
  CreationCommand,
  Entry,
  ExportFilesInput,
  ExportReport,
  ImportFilesInput,
  ImportPlan,
  ImportReport
} from '../contracts/index.ts';
import type { CreationService } from '../service.ts';
import { parseIllustration } from '../text.ts';

const id = Type.String({ minLength: 1 });
const nullableId = Type.Union([id, Type.Null()]);
const formatSchema = Type.Union([Type.Literal('txt'), Type.Literal('markdown')]);
const object = <T extends Record<string, TSchema>>(fields: T) => Type.Object(fields, { additionalProperties: false });
const source = {
  sourcePath: id,
  parentIndex: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  title: Type.String()
};
const fileInputs = {
  prepareImport: object({ paths: Type.Array(id, { minItems: 1 }) }),
  addFiles: object({ commandId: id, workId: id, parentId: nullableId, paths: Type.Array(id, { minItems: 1 }) }),
  locateFile: object({ workId: id, entryId: id, trashed: Type.Boolean() }),
  prepareWorkFiles: object({ workId: id }),
  importFiles: object({
    commandId: id,
    workId: id,
    parentId: nullableId,
    section: Type.Union([Type.Literal('manuscript'), Type.Literal('resource')]),
    entries: Type.Array(
      Type.Union([
        object({ ...source, kind: Type.Literal('directory'), format: Type.Null() }),
        object({ ...source, kind: Type.Literal('document'), format: formatSchema })
      ]),
      { minItems: 1 }
    ),
    skippedPaths: Type.Array(Type.String())
  }),
  inspectWorkPackage: object({ path: id }),
  inspectWorkFiles: object({ workId: id }),
  exportWorkPackage: object({ workId: id, path: id, include: Type.Optional(Type.Array(id)) }),
  listWorkBackupSources: object({}),
  importWorkPackage: object({
    commandId: id,
    path: id,
    source: object({ workId: id, version: id }),
    mode: Type.Union([Type.Literal('add'), Type.Literal('copy'), Type.Literal('overwrite')]),
    selection: Type.Optional(object({ include: Type.Array(id), local: Type.Array(id), reuse: Type.Array(id) }))
  }),
  listWorkSnapshots: object({}),
  restoreWorkSnapshot: object({ commandId: id, workId: id, recoveryVersion: Type.Optional(id) }),
  exportFiles: object({
    workId: id,
    directory: id,
    target: Type.Union([
      object({ kind: Type.Literal('document'), documentId: id, format: formatSchema }),
      object({ kind: Type.Literal('manuscript'), format: formatSchema }),
      object({ kind: Type.Literal('book') })
    ])
  })
};
export const fileCommandValidator = Compile(
  Type.Union(Object.entries(fileInputs).map(([method, input]) => object({ method: Type.Literal(method), input })))
);
export type FileCommand = Extract<CreationCommand, { method: keyof typeof fileInputs }>;

function absolutePath(path: string): void {
  if (!isAbsolute(path)) throw new Error('文件交换需要绝对路径');
}

/** 原文件按 UTF-8 读取，保留 BOM、换行和尾部空白；解码失败时交给作者处理。 */
async function readOriginal(path: string): Promise<string> {
  const bytes = await readFile(path);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`文件不是有效的 UTF-8 文本，请转换编码后重试：${path}`);
  }
}

export async function prepareImport(paths: string[]): Promise<ImportPlan> {
  const plan: ImportPlan = { commandId: randomUUID(), entries: [], skippedPaths: [] };
  const collator = new Intl.Collator('zh-CN', { numeric: true });
  async function visit(path: string, parentIndex: number | null): Promise<void> {
    absolutePath(path);
    const stat = await lstat(path);
    const extension = extname(path);
    const format =
      extension.toLowerCase() === '.txt'
        ? 'txt'
        : ['.md', '.markdown'].includes(extension.toLowerCase())
          ? 'markdown'
          : null;
    if (stat.isDirectory()) {
      const index = plan.entries.length;
      plan.entries.push({ sourcePath: path, parentIndex, title: basename(path), kind: 'directory', format: null });
      // readdir 返回本次独占的数组；项目 ES2022 类型库使用原地排序。
      const names = (await readdir(path)).sort(collator.compare);
      for (const name of names) await visit(join(path, name), index);
    } else if (stat.isFile() && format) {
      plan.entries.push({ sourcePath: path, parentIndex, title: basename(path, extension), kind: 'document', format });
    } else {
      plan.skippedPaths.push(path);
    }
  }
  for (const path of paths) await visit(path, null);
  return plan;
}

export async function importFiles(service: CreationService, input: ImportFilesInput): Promise<ImportReport> {
  // 一次校验整份层级，拒绝无效计划后再开始产生业务提交。
  input.entries.forEach((entry, index) => {
    absolutePath(entry.sourcePath);
    if (
      entry.parentIndex !== null &&
      (entry.parentIndex >= index || input.entries[entry.parentIndex]!.kind !== 'directory')
    ) {
      throw new Error('导入计划的父目录必须位于子项之前');
    }
  });
  const report: ImportReport = { entries: [], failure: null };
  for (const [index, entry] of input.entries.entries()) {
    try {
      const parentId = entry.parentIndex === null ? input.parentId : report.entries[entry.parentIndex]!.id;
      const common = {
        commandId: `${input.commandId}:${index}`,
        workId: input.workId,
        parentId,
        section: input.section,
        title: entry.title
      };
      const created =
        entry.kind === 'directory'
          ? service.createEntry({ ...common, kind: 'directory' })
          : service.createEntry({
              ...common,
              kind: 'document',
              format: entry.format,
              content: await readOriginal(entry.sourcePath)
            });
      report.entries.push(created);
    } catch (error) {
      report.failure = { index, message: error instanceof Error ? error.message : '文件导入失败' };
      break;
    }
  }
  return report;
}

/** 只清理导出路径名称；标题和正文仍按保存的原字符输出。 */
function exportName(title: string): string {
  // Windows 文件名禁止控制字符，需和其他禁用字符一起替换。
  // oxlint-disable-next-line no-control-regex
  let name = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[ .]+$/, '');
  if (!name) throw new Error('标题无法生成有效文件名，请修改标题后导出');
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(name)) name = `_${name}`;
  return name;
}

/** chunks 收到最终文件路径；需要附件目录时为正文与同名目录一起独占命名，失败时只清理本次创建的路径。 */
async function writeExport(
  directory: string,
  title: string,
  extension: string,
  chunks: (path: string) => Iterable<string> | AsyncIterable<string>,
  reserveAssets = false
): Promise<string> {
  const name = exportName(title);
  for (let suffix = 1; ; suffix += 1) {
    const path = join(directory, `${name}${suffix === 1 ? '' : ` (${suffix})`}.${extension}`);
    const file = await open(path, 'wx').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') return null;
      throw error;
    });
    if (!file) continue;
    let createdAssetDir: string | null = null;
    if (reserveAssets) {
      const folder = assetDirectory(path);
      try {
        await mkdir(folder);
        createdAssetDir = folder;
      } catch (error) {
        await file.close();
        await unlink(path);
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
    }
    let complete = false;
    try {
      for await (const chunk of chunks(path)) await file.writeFile(chunk, 'utf8');
      await file.close();
      complete = true;
      return path;
    } finally {
      if (!complete) {
        await file.close();
        await unlink(path);
        if (createdAssetDir) await rm(createdAssetDir, { recursive: true, force: true });
      }
    }
  }
}

async function createExportDirectory(directory: string, title: string): Promise<string> {
  const name = exportName(title);
  for (let suffix = 1; ; suffix += 1) {
    const path = join(directory, `${name}${suffix === 1 ? '' : ` (${suffix})`}`);
    try {
      // 独占创建；已有目录也另起名称，避免合并两次导出的层级。
      await mkdir(path);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

function manuscriptOrder(entries: Entry[]): Entry[] {
  const children = new Map<string | null, Entry[]>();
  for (const entry of entries) {
    if (entry.section !== 'manuscript') continue;
    const siblings = children.get(entry.parentId);
    if (siblings) siblings.push(entry);
    else children.set(entry.parentId, [entry]);
  }
  const ordered: Entry[] = [];
  function visit(parentId: string | null): void {
    for (const entry of children.get(parentId) ?? []) {
      ordered.push(entry);
      if (entry.kind === 'directory') visit(entry.id);
    }
  }
  // listEntries 已按同级 position 排序，深度优先展开保留目录顺序。
  visit(null);
  return ordered;
}

function assetDirectory(path: string): string {
  return path.slice(0, -extname(path).length);
}

function hasMarkdownImages(content: string, files: ReadonlyMap<string, Entry>): boolean {
  for (const line of content.split('\n')) {
    const illustration = parseIllustration(line.replace(/\r$/, ''));
    if (illustration && files.has(illustration.entryId)) return true;
  }
  return false;
}

async function copyIllustration(sourcePath: string, folder: string): Promise<string> {
  const extension = extname(sourcePath);
  const stem = basename(sourcePath, extension);
  for (let suffix = 1; ; suffix += 1) {
    const name = `${stem}${suffix === 1 ? '' : ` (${suffix})`}${extension}`;
    try {
      // 让目标盘判断大小写等价和重名，链接只用独占复制成功的文件名。
      await copyFile(sourcePath, join(folder, name), constants.COPYFILE_EXCL);
      return `${basename(folder)}/${name}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/**
 * 插图导出：TXT 输出 `[插图：说明]`；Markdown 把图片复制到与文件同名的文件夹并改为相对路径。
 * 图片条目已不在正常目录中时按 TXT 写法输出说明。
 */
async function* exportLines(
  service: CreationService,
  workId: string,
  content: string,
  files: ReadonlyMap<string, Entry>,
  path: string,
  copied: Map<string, string>
): AsyncGenerator<string> {
  const lines = content.split('\n');
  for (const [index, line] of lines.entries()) {
    if (index > 0) yield '\n';
    const illustration = parseIllustration(line.replace(/\r$/, ''));
    if (!illustration) {
      yield line;
      continue;
    }
    const image = files.get(illustration.entryId);
    if (!image) {
      yield `[插图：${illustration.caption}]`;
      continue;
    }
    let relative = copied.get(image.id);
    if (!relative) {
      const sourcePath = join(service.entryFileDir(workId, image.id), image.fileName!);
      relative = await copyIllustration(sourcePath, assetDirectory(path));
      copied.set(image.id, relative);
    }
    yield `![${illustration.caption}](<${relative}>)`;
  }
}

export async function exportFiles(service: CreationService, input: ExportFilesInput): Promise<ExportReport> {
  absolutePath(input.directory);
  const entries = service.listEntries(input.workId);
  const target = input.target;
  const selected =
    target.kind === 'document'
      ? entries.filter(entry => entry.id === target.documentId && entry.kind === 'document')
      : manuscriptOrder(entries);
  if (!selected.some(entry => entry.kind === 'document')) throw new Error('没有可导出的文稿或资料');
  const format = target.kind === 'book' ? 'txt' : target.format;
  // 预留附件目录和复制插图共用开始时的文件条目，期间移入回收站或恢复的图片从下次导出起生效。
  const files = new Map<string, Entry>();
  if (format === 'markdown') {
    for (const entry of entries) if (entry.kind === 'file') files.set(entry.id, entry);
  }
  // 导出固定所选修订，异步磁盘写入期间的保存不会混入这次输出。
  const contents = (items: Entry[]) =>
    async function* (path: string): AsyncGenerator<string> {
      const copied = new Map<string, string>();
      for (const [index, entry] of items.entries()) {
        if (index > 0) yield '\n\n';
        const revision = service.readRevision(input.workId, entry.revisionId);
        yield `${format === 'markdown' ? '# ' : ''}${revision.snapshot.title}`;
        if (entry.kind !== 'document') continue;
        yield '\n\n';
        if (entry.format === 'markdown')
          yield* exportLines(service, input.workId, revision.snapshot.content!, files, path, copied);
        else yield revision.snapshot.content!;
      }
    };
  const report: ExportReport = { paths: [], failure: null };
  let currentDocument: string | null = null;
  try {
    if (target.kind === 'book') {
      const work = service.getWork(input.workId)!;
      report.paths.push(await writeExport(input.directory, work.title, 'txt', contents(selected)));
    } else {
      const directories = new Map<string | null, string>([[null, input.directory]]);
      for (const entry of selected) {
        currentDocument = entry.kind === 'document' ? entry.id : null;
        const directory = target.kind === 'document' ? input.directory : directories.get(entry.parentId)!;
        if (entry.kind === 'directory') {
          directories.set(entry.id, await createExportDirectory(directory, entry.title));
        } else {
          const revision = service.readRevision(input.workId, entry.revisionId);
          const reserveAssets =
            files.size > 0 && entry.format === 'markdown' && hasMarkdownImages(revision.snapshot.content!, files);
          report.paths.push(
            await writeExport(directory, entry.title, format === 'txt' ? 'txt' : 'md', contents([entry]), reserveAssets)
          );
        }
      }
    }
  } catch (error) {
    report.failure = { documentId: currentDocument, message: error instanceof Error ? error.message : '文件导出失败' };
  }
  return report;
}
