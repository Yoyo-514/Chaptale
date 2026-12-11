/** 归档图片生成时引用的参考图摘要；不存本机绝对路径，便于跨设备导出与安全展示。 */
export interface ImageReferenceSummary {
  kind: 'entry' | 'attachment' | 'local_file';
  label: string;
  entryId?: string;
}

/** 图片生成用量摘要（与 pi ImageUsage 对齐，字段按协议可用性提供）。 */
export interface ImageGenerationUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cost?: number;
}

/** 协议可选高级生成参数（供预览灯箱展示及“用此参数再次生成”回填）。 */
export interface ImageGenerationExtraParams {
  seed?: number;
  steps?: number;
  cfgScale?: number;
  samplerName?: string;
  denoisingStrength?: number;
  profileId?: string;
  profileName?: string;
}

/** 写入作品库 image_generations 表的归档图片生成溯源元数据（不含 entryId）。 */
export interface ImageGenerationRecordInput {
  prompt: string;
  negativePrompt: string | null;
  provider: string;
  model: string;
  aspectRatio: string | null;
  size: string | null;
  params: ImageGenerationExtraParams | null;
  references: ImageReferenceSummary[];
  source: 'agent' | 'manual';
  sourceSessionId: string | null;
  usage: ImageGenerationUsage | null;
  createdAt: number;
}

/** 按作品文件条目查询到的完整生成溯源记录。 */
export interface ImageGenerationMetadata extends ImageGenerationRecordInput {
  entryId: string;
}

/** 将已落盘的生成图复制到资料区文件条目并原子写入生成溯源。 */
export interface AddGeneratedImageFileInput {
  commandId: string;
  workId: string;
  parentId: string | null;
  sourcePath: string;
  fileName: string;
  title?: string;
  imageGeneration: ImageGenerationRecordInput;
}
