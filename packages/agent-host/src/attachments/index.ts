export {
  attachmentsBlockPrefix,
  attachmentsBlockSuffix,
  formatAttachmentsBlock,
  type HydratedAttachmentNote,
  serializePromptCommentJson,
  sessionAttachmentContextExtension
} from './context-hydration.ts';
export {
  existingSessionAttachmentsDir,
  inferAttachmentKind,
  inferAttachmentMimeType,
  isBitmapImageMime,
  isInsideSessionAttachments,
  locateSessionAttachment,
  materializeAttachments,
  type MaterializedAttachments,
  moveSessionAttachments,
  sanitizeAttachmentFileName,
  saveGeneratedAttachment,
  sessionAttachmentsDir
} from './store.ts';
