import type {
  AssistantImages,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesOptions,
  ImagesOutputContent
} from '@earendil-works/pi-ai';
import { randomInt, randomUUID } from 'node:crypto';

import { validateComfyWorkflowJson } from '../config.ts';
import {
  extensionForImageMime,
  extractPromptAndReferences,
  makeErrorImageResult,
  mergeHeaders,
  normalizeHttpError,
  readProviderMetadata,
  resolvePixelDimensions,
  sniffImageMimeType
} from '../params.ts';

export interface ComfyWorkflowVariables {
  prompt: string;
  negativePrompt: string;
  width: number;
  height: number;
  seed: number;
  steps: number;
  cfg: number;
  denoise: number;
  images: string[];
}

const exactNumberPlaceholders: Record<
  string,
  keyof Pick<ComfyWorkflowVariables, 'width' | 'height' | 'seed' | 'steps' | 'cfg' | 'denoise'>
> = {
  '{{width}}': 'width',
  '{{height}}': 'height',
  '{{seed}}': 'seed',
  '{{steps}}': 'steps',
  '{{cfg}}': 'cfg',
  '{{denoise}}': 'denoise'
};

/**
 * 纯 JSON AST 占位符替换，不执行任何表达式或脚本：
 * - 字符串值恰好等于数值占位符（如 `"{{width}}"`）时替换为 JSON number；
 * - 字符串内出现 `{{prompt}}`、`{{negative_prompt}}`、`{{image_1}}` 等时做内插替换；
 * - 若传入参考图但模板未声明 `{{image_1}}`，直接报错，绝不静默丢弃参考图。
 */
export function renderComfyWorkflow(templateJson: string, vars: ComfyWorkflowVariables): Record<string, unknown> {
  const root = validateComfyWorkflowJson(templateJson);
  let sawImage1 = false;

  function transform(node: unknown): unknown {
    if (typeof node === 'string') {
      const numericKey = exactNumberPlaceholders[node];
      if (numericKey) return vars[numericKey];
      if (node.includes('{{image_1}}')) sawImage1 = true;
      let next = node.replaceAll('{{prompt}}', vars.prompt).replaceAll('{{negative_prompt}}', vars.negativePrompt);
      next = next.replace(/\{\{image_(\d+)\}\}/gu, (token, indexText: string) => {
        const index = Number.parseInt(indexText, 10) - 1;
        return index >= 0 && index < vars.images.length ? vars.images[index]! : token;
      });
      return next;
    }
    if (Array.isArray(node)) {
      return node.map(item => transform(item));
    }
    if (node && typeof node === 'object') {
      const result: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node)) {
        result[key] = transform(value);
      }
      return result;
    }
    return node;
  }

  const rendered = transform(root) as Record<string, unknown>;
  if (vars.images.length > 0 && !sawImage1) {
    throw new Error('当前 ComfyUI 工作流未声明 {{image_1}} 参考图占位符，无法传入参考图');
  }
  return rendered;
}

interface ComfyUploadResponse {
  name?: string;
  subfolder?: string;
}

interface ComfyPromptResponse {
  prompt_id?: string;
  error?: string | { message?: string };
  node_errors?: Record<string, unknown>;
}

interface ComfyHistoryImage {
  filename: string;
  subfolder?: string;
  type?: string;
}

interface ComfyHistoryEntry {
  status?: {
    status_str?: string;
    completed?: boolean;
    messages?: Array<[string, Record<string, unknown>]>;
  };
  outputs?: Record<string, { images?: ComfyHistoryImage[] }>;
}

function authHeader(apiKey?: string): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('已取消', 'AbortError'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('已取消', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function interruptComfyUi(base: string, headers: Record<string, string>): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    await fetch(new URL('interrupt', base), {
      method: 'POST',
      headers,
      signal: controller.signal
    });
  } catch {
    // 取消时尽力通知 ComfyUI 中断，不掩盖原始取消状态。
  } finally {
    clearTimeout(timer);
  }
}

/** ComfyUI API 格式工作流协议：参考图上传 → 占位符替换 → /prompt → /history 轮询 → /view 拉图。 */
export async function generateComfyUiImages(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options?: ImagesOptions
): Promise<AssistantImages> {
  const base = `${model.baseUrl.replace(/\/+$/u, '')}/`;
  const baseHeaders = mergeHeaders(model.headers, options?.headers, authHeader(options?.apiKey));
  let queued = false;

  try {
    const { prompt, references } = extractPromptAndReferences(context);
    const meta = readProviderMetadata(options);
    const templateJson = meta.comfyWorkflowJson?.trim() ?? '';
    if (!templateJson) {
      throw new Error('ComfyUI 档案缺少工作流模板 JSON');
    }

    const { width, height } = resolvePixelDimensions(options?.aspectRatio, options?.size);
    const seed = meta.seed !== undefined && meta.seed >= 0 ? meta.seed : randomInt(1, 2_147_483_647);

    // 上传参考图前先按占位符做静态校验，避免未声明 {{image_1}} 时白传文件。
    if (references.length > 0) {
      renderComfyWorkflow(templateJson, {
        prompt,
        negativePrompt: meta.negativePrompt ?? '',
        width,
        height,
        seed,
        steps: meta.steps ?? 20,
        cfg: meta.cfgScale ?? 7,
        denoise: meta.denoisingStrength ?? 0.75,
        images: references.map((_, index) => `placeholder-${index + 1}.png`)
      });
    }

    const uploadedNames: string[] = [];
    for (const [index, reference] of references.entries()) {
      const bytes = Buffer.from(reference.data, 'base64');
      const ext = extensionForImageMime(reference.mimeType);
      const form = new FormData();
      form.append('image', new Blob([bytes], { type: reference.mimeType }), `chaptale-ref-${index + 1}${ext}`);
      form.append('overwrite', 'true');
      const uploadResponse = await fetch(new URL('upload/image', base), {
        method: 'POST',
        headers: baseHeaders,
        body: form,
        signal: options?.signal
      });
      const uploadText = await uploadResponse.text();
      if (!uploadResponse.ok) {
        throw new Error(normalizeHttpError(uploadResponse.status, uploadText, 'ComfyUI 上传参考图'));
      }
      const uploaded = JSON.parse(uploadText) as ComfyUploadResponse;
      if (!uploaded.name) throw new Error('ComfyUI 上传参考图未返回文件名');
      uploadedNames.push(uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name);
    }

    const renderedWorkflow = renderComfyWorkflow(templateJson, {
      prompt,
      negativePrompt: meta.negativePrompt ?? '',
      width,
      height,
      seed,
      steps: meta.steps ?? 20,
      cfg: meta.cfgScale ?? 7,
      denoise: meta.denoisingStrength ?? 0.75,
      images: uploadedNames
    });

    const promptResponse = await fetch(new URL('prompt', base), {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: renderedWorkflow, client_id: randomUUID() }),
      signal: options?.signal
    });
    const promptText = await promptResponse.text();
    if (!promptResponse.ok) {
      throw new Error(normalizeHttpError(promptResponse.status, promptText, 'ComfyUI 提交工作流'));
    }

    const promptBody = JSON.parse(promptText) as ComfyPromptResponse;
    if (!promptBody.prompt_id) {
      const errDetail =
        typeof promptBody.error === 'string' ? promptBody.error : promptBody.error?.message || '未返回 prompt_id';
      throw new Error(`ComfyUI 拒绝了工作流：${errDetail}`);
    }
    queued = true;

    const promptId = promptBody.prompt_id;
    const pollIntervalMs = meta.comfyPollIntervalMs ?? 500;
    let entry: ComfyHistoryEntry | undefined;

    for (;;) {
      const historyResponse = await fetch(new URL(`history/${encodeURIComponent(promptId)}`, base), {
        method: 'GET',
        headers: baseHeaders,
        signal: options?.signal
      });
      const historyText = await historyResponse.text();
      if (!historyResponse.ok) {
        throw new Error(normalizeHttpError(historyResponse.status, historyText, 'ComfyUI 查询任务状态'));
      }
      const historyMap = JSON.parse(historyText) as Record<string, ComfyHistoryEntry | undefined>;
      const current = historyMap[promptId];
      if (current) {
        if (current.status?.status_str === 'error') {
          throw new Error('ComfyUI 执行工作流失败，请检查 ComfyUI 控制台日志与节点参数');
        }
        if (current.outputs && Object.keys(current.outputs).length > 0) {
          entry = current;
          break;
        }
        if (current.status?.completed) {
          entry = current;
          break;
        }
      }
      await abortableDelay(pollIntervalMs, options?.signal);
    }

    // 兼容 SaveImage / PreviewImage 等任意输出节点，遍历全部含 images 数组的输出。
    const imageRefs: ComfyHistoryImage[] = [];
    for (const nodeOutput of Object.values(entry.outputs ?? {})) {
      if (Array.isArray(nodeOutput.images)) {
        for (const item of nodeOutput.images) {
          if (item && typeof item.filename === 'string' && item.filename) {
            imageRefs.push(item);
          }
        }
      }
    }

    if (imageRefs.length === 0) {
      throw new Error('ComfyUI 工作流执行完成但未输出图片节点');
    }

    const output: ImagesOutputContent[] = [];
    for (const imageRef of imageRefs) {
      const viewUrl = new URL('view', base);
      viewUrl.searchParams.set('filename', imageRef.filename);
      if (imageRef.subfolder) viewUrl.searchParams.set('subfolder', imageRef.subfolder);
      if (imageRef.type) viewUrl.searchParams.set('type', imageRef.type);
      const imageResponse = await fetch(viewUrl, {
        method: 'GET',
        headers: baseHeaders,
        signal: options?.signal
      });
      if (!imageResponse.ok) {
        throw new Error(`ComfyUI 拉取生成图失败（HTTP ${imageResponse.status}）`);
      }
      const bytes = new Uint8Array(await imageResponse.arrayBuffer());
      const headerMime = imageResponse.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      output.push({
        type: 'image',
        mimeType: sniffImageMimeType(bytes, headerMime || 'image/png'),
        data: Buffer.from(bytes).toString('base64')
      });
    }

    return {
      api: model.api,
      provider: model.provider,
      model: model.id,
      output,
      stopReason: 'stop',
      timestamp: Date.now()
    };
  } catch (error) {
    if (queued && options?.signal?.aborted) {
      await interruptComfyUi(base, baseHeaders);
    }
    return makeErrorImageResult(model, error, options?.signal);
  }
}

/** 探测本机 ComfyUI 服务连通性（GET /system_stats）。 */
export async function testComfyUiConnection(
  baseUrl: string,
  options?: { apiKey?: string; headers?: Record<string, string>; signal?: AbortSignal }
): Promise<void> {
  const base = `${baseUrl.replace(/\/+$/u, '')}/`;
  const response = await fetch(new URL('system_stats', base), {
    method: 'GET',
    headers: mergeHeaders(undefined, options?.headers, authHeader(options?.apiKey)),
    signal: options?.signal
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(normalizeHttpError(response.status, bodyText, 'ComfyUI'));
  }
}
