import type Database from 'better-sqlite3';

import type {
  ImageGenerationExtraParams,
  ImageGenerationMetadata,
  ImageGenerationUsage,
  ImageReferenceSummary
} from '@chaptale/creation/contracts';

/** 作品库第 3 版迁移建表语句：记录归档图片条目的生成溯源，不存本机绝对路径。 */
export const imageGenerationSchema = `
  CREATE TABLE image_generations (
    entryId TEXT PRIMARY KEY REFERENCES entries(id),
    prompt TEXT NOT NULL,
    negativePrompt TEXT,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    aspectRatio TEXT,
    size TEXT,
    paramsJson TEXT,
    referenceSummaryJson TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('agent', 'manual')),
    sourceSessionId TEXT,
    usageJson TEXT,
    createdAt INTEGER NOT NULL
  ) STRICT;
`;

interface ImageGenerationRow {
  entryId: string;
  prompt: string;
  negativePrompt: string | null;
  provider: string;
  model: string;
  aspectRatio: string | null;
  size: string | null;
  paramsJson: string | null;
  referenceSummaryJson: string;
  source: 'agent' | 'manual';
  sourceSessionId: string | null;
  usageJson: string | null;
  createdAt: number;
}

export function insertImageGeneration(database: Database.Database, metadata: ImageGenerationMetadata): void {
  database
    .prepare(
      `INSERT INTO image_generations (
        entryId, prompt, negativePrompt, provider, model, aspectRatio, size,
        paramsJson, referenceSummaryJson, source, sourceSessionId, usageJson, createdAt
      ) VALUES (
        @entryId, @prompt, @negativePrompt, @provider, @model, @aspectRatio, @size,
        @paramsJson, @referenceSummaryJson, @source, @sourceSessionId, @usageJson, @createdAt
      )`
    )
    .run({
      entryId: metadata.entryId,
      prompt: metadata.prompt,
      negativePrompt: metadata.negativePrompt,
      provider: metadata.provider,
      model: metadata.model,
      aspectRatio: metadata.aspectRatio,
      size: metadata.size,
      paramsJson: metadata.params ? JSON.stringify(metadata.params) : null,
      referenceSummaryJson: JSON.stringify(metadata.references),
      source: metadata.source,
      sourceSessionId: metadata.sourceSessionId,
      usageJson: metadata.usage ? JSON.stringify(metadata.usage) : null,
      createdAt: metadata.createdAt
    });
}

export function getImageGeneration(database: Database.Database, entryId: string): ImageGenerationMetadata | null {
  const row = database
    .prepare(
      `SELECT entryId, prompt, negativePrompt, provider, model, aspectRatio, size,
        paramsJson, referenceSummaryJson, source, sourceSessionId, usageJson, createdAt
       FROM image_generations WHERE entryId = ?`
    )
    .get(entryId) as ImageGenerationRow | undefined;
  if (!row) return null;
  return {
    entryId: row.entryId,
    prompt: row.prompt,
    negativePrompt: row.negativePrompt,
    provider: row.provider,
    model: row.model,
    aspectRatio: row.aspectRatio,
    size: row.size,
    params: row.paramsJson === null ? null : (JSON.parse(row.paramsJson) as ImageGenerationExtraParams),
    references: JSON.parse(row.referenceSummaryJson) as ImageReferenceSummary[],
    source: row.source,
    sourceSessionId: row.sourceSessionId,
    usage: row.usageJson === null ? null : (JSON.parse(row.usageJson) as ImageGenerationUsage),
    createdAt: row.createdAt
  };
}

export function deletePurgedImageGenerations(database: Database.Database): void {
  database.prepare('DELETE FROM image_generations WHERE entryId IN (SELECT id FROM temp.purge_ids)').run();
}
