/** 一次 embedding 调用用到的连接；dimensions 为 null 时不向服务指定维度。 */
export interface EmbeddingConnection {
  baseUrl: string;
  model: string;
  dimensions: number | null;
  apiKey?: string;
}

/** 检索服务没有完成请求。retryable 表示服务繁忙或暂时连不上，稍后再试可能成功。 */
export class EmbeddingRequestError extends Error {
  readonly retryable: boolean;
  /** 服务通过 Retry-After 要求的等待时间。 */
  readonly retryAfterMs: number | undefined;

  constructor(message: string, retryable: boolean, retryAfterMs?: number) {
    super(message);
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

function failureMessage(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const message = typeof body.error === 'object' ? body.error?.message : (body.error ?? body.message);
    if (typeof message === 'string' && message) return message;
  } catch {
    // 不是 JSON 时直接展示服务返回的文字。
  }
  return text.trim().slice(0, 200);
}

/** 按 OpenAI 兼容的 /embeddings 接口为每段文字取一个向量，顺序与 input 一致。 */
export async function embed(
  { baseUrl, model, dimensions, apiKey }: EmbeddingConnection,
  input: readonly string[],
  signal?: AbortSignal
): Promise<Float32Array[]> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey && { Authorization: `Bearer ${apiKey}` }) },
      body: JSON.stringify({ model, input, encoding_format: 'float', ...(dimensions !== null && { dimensions }) }),
      signal
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new EmbeddingRequestError('无法连接检索服务，请检查服务地址和网络', true);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new EmbeddingRequestError('读取检索服务响应失败，连接已中断', true);
  }
  if (!response.ok) {
    const detail = failureMessage(text);
    const wait = Number(response.headers.get('retry-after'));
    throw new EmbeddingRequestError(
      `检索服务返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`,
      response.status === 429 || response.status >= 500,
      Number.isFinite(wait) && response.headers.has('retry-after') ? wait * 1000 : undefined
    );
  }

  let data: unknown;
  try {
    data = (JSON.parse(text) as { data?: unknown }).data;
  } catch {
    throw new EmbeddingRequestError('检索服务返回的不是 JSON，请确认服务地址指向 OpenAI 兼容接口', false);
  }
  if (!Array.isArray(data) || data.length !== input.length) {
    throw new EmbeddingRequestError('检索服务返回的向量与请求的文字对不上', false);
  }
  // 校验每项 index 严格覆盖 0..input.length-1 且无重复，再按编号归位。
  const ordered = Array.from<Float32Array | undefined>({ length: input.length });
  for (const item of data as unknown[]) {
    if (typeof item !== 'object' || item === null) {
      throw new EmbeddingRequestError('检索服务返回的向量位置无效或重复', false);
    }
    const { index, embedding } = item as { index?: unknown; embedding?: unknown };
    if (
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= input.length ||
      ordered[index] !== undefined
    ) {
      throw new EmbeddingRequestError('检索服务返回的向量位置无效或重复', false);
    }
    if (!Array.isArray(embedding)) {
      throw new EmbeddingRequestError('检索服务返回的向量与请求的文字对不上', false);
    }
    const vector = new Float32Array(embedding.length);
    for (let position = 0; position < embedding.length; position++) {
      const value = embedding[position];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new EmbeddingRequestError('检索服务返回的向量里有不是数字的值', false);
      }
      vector[position] = value;
    }
    ordered[index] = vector;
  }
  const vectors = ordered as Float32Array[];
  const width = vectors[0]?.length ?? 0;
  if (width === 0 || vectors.some(vector => vector.length !== width))
    throw new EmbeddingRequestError('检索服务返回的向量与请求的文字对不上', false);
  if (dimensions !== null && width !== dimensions)
    throw new EmbeddingRequestError(`检索服务返回 ${width} 维向量，与设置的 ${dimensions} 维不一致`, false);
  return vectors;
}
