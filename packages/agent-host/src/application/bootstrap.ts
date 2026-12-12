import {
  defineTool,
  createReadToolDefinition,
  createLsToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition
} from '@earendil-works/pi-coding-agent';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { CreationApplication } from '@chaptale/creation/application';

import { ImageGenerationConfiguration } from '../images/config.ts';
import { builtinWritingInstructions } from '../instructions/builtin.ts';
import { EmbeddingConfiguration } from '../retrieval/config.ts';
import { HostModelConfiguration } from '../runtime/model-configuration.ts';
import { createHostModelRuntime } from '../runtime/model-runtime.ts';
import { HostApplication } from './host-application.ts';

/** 平台提供已解析的私有目录；Node 业务装配不依赖进程通信方式。 */
export interface HostBootstrapOptions {
  cwd: string;
  agentDir: string;
  configDir: string;
  sessionDir: string;
  /** 手动生图本机暂存目录（按 `<workId>/` 分作品）；省略时与 `sessionDir` 同级。 */
  generatedDir?: string;
  settingsFile: string;
  /** 同一宿主持有的作品应用；提供时接入作品工具，生命周期由调用方管理。 */
  creation?: CreationApplication;
}

export async function createHostApplication(options: HostBootstrapOptions): Promise<HostApplication> {
  const generatedDir = options.generatedDir ?? join(dirname(options.sessionDir), 'generated');
  await Promise.all(
    [options.configDir, options.agentDir, options.sessionDir, generatedDir, options.cwd].map(directory =>
      mkdir(directory, { recursive: true })
    )
  );
  const runtime = await createHostModelRuntime({ configDir: options.configDir });
  return HostApplication.create({
    ...options,
    generatedDir,
    builtinInstructions: builtinWritingInstructions,
    modelRuntime: runtime,
    modelConfiguration: new HostModelConfiguration(options.configDir, runtime),
    embeddingConfiguration: new EmbeddingConfiguration(options.configDir),
    imageGenerationConfiguration: new ImageGenerationConfiguration(options.configDir),
    // 文件工具仍逐次请求授权；作品工具由 HostApplication 装配并复核会话模式。
    tools: cwd => [
      defineTool(createReadToolDefinition(cwd)),
      defineTool({ ...createLsToolDefinition(cwd), exposure: 'deferred' }),
      defineTool({ ...createFindToolDefinition(cwd), exposure: 'deferred' }),
      defineTool({ ...createGrepToolDefinition(cwd), exposure: 'deferred' })
    ]
  });
}
