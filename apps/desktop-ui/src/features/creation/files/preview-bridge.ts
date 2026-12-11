import { shallowRef } from 'vue';

import type { ImageGenerationMetadata } from '@chaptale/creation/contracts';

/** 图片预览灯箱的跨模块跳转动作；由布局层统一注册，保持 creation 单向依赖。 */
export interface FilePreviewHandlers {
  onRegenerate?: (metadata: ImageGenerationMetadata) => void;
  onOpenSession?: (sessionId: string) => void;
}

export const filePreviewHandlers = shallowRef<FilePreviewHandlers>();

export function setFilePreviewHandlers(handlers: FilePreviewHandlers | undefined) {
  filePreviewHandlers.value = handlers;
}
