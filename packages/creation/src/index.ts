export { CreationService } from './service.ts';
export { registerImportedFiles } from './library/work-package.ts';
export {
  CommandConflictError,
  RevisionConflictError,
  DraftConflictError,
  EntryLocationConflictError
} from './errors.ts';
export type {
  CreationRepository,
  IndexedSessionFile,
  IndexedSessionMessage,
  SessionIndexRepository,
  SessionMessageHit,
  LibraryRepository,
  WorkRepository,
  CommandCommit,
  CommitEffect,
  CommitResult,
  RecordRevision,
  RelationRevision,
  SearchNote,
  StoredVector,
  VectorIndexTarget,
  WorkSearchMatches,
  WorkSearchQuery
} from './repository.ts';
