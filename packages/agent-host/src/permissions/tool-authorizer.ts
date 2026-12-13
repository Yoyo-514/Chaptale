import { matchesMcpPermission, type McpCallTarget, mcpServerIdentity, type SessionMcpBridge } from '../mcp/index.ts';
import {
  generateImageToolName,
  type Approval,
  type ApprovalScope,
  type HostChange,
  type McpApprovalRememberTarget,
  type ToolPermission,
  type ToolPermissionScope
} from '../protocol/index.ts';
import type { HostToolDecision, HostToolRequest } from '../tools/tool-access.ts';
import { type PendingApprovalEntry, ToolApprovals } from './approvals.ts';
import { inspectFsReadPath, inspectFsReadTarget, matchesFsReadPermission } from './fs-read.ts';
import type { ToolPermissionDraft } from './rules.ts';

/** 作者记住的放行规则；由本机设置保存。 */
export interface ToolPermissionStore {
  permissionsFor(sessionId: string, workId: string | null): ToolPermission[];
  /** 只有在正式提交时请求仍有效，才新增规则。 */
  addToolPermission(draft: ToolPermissionDraft, isPending: () => boolean): Promise<boolean>;
}

export interface ToolAuthorizerOptions {
  rules: ToolPermissionStore;
  emit: (change: HostChange) => void;
  /** 规则写入后通知界面刷新设置。 */
  onRulesChanged: () => void;
  /** 作品是否还在作品库中；进了回收站的作品不能再保存作品级规则。 */
  workExists: (workId: string) => boolean;
}

/** 一次调用所在会话的授权条件。 */
export interface ToolCallScope {
  /** 会话归属的有效作品；未归属或作品已在回收站时为 null。 */
  workId: string | null;
  mcp: SessionMcpBridge;
  /** 目标是否落在已启用技能的目录内。 */
  allowsSkillTarget: (target: string) => boolean;
  /** 目标是否落在当前会话自己的附件目录内（仅自动放行原生只读工具与生图参考图）。 */
  allowsAttachmentTarget?: (target: string) => Promise<boolean> | boolean;
  /** 校验当前会话是否允许 Agent 调用 generate_image；未开启时直接拒绝。 */
  authorizeImageGeneration?: () => Promise<HostToolDecision>;
}

/**
 * 作品工具以外的调用授权：MCP 按服务逐台求值，原生只读文件工具按目标路径求值，其余一律询问作者。
 * 每次调用都读取当前规则，撤权立即生效。
 */
export class ToolAuthorizer {
  private readonly approvals: ToolApprovals;
  private readonly options: ToolAuthorizerOptions;

  constructor(options: ToolAuthorizerOptions) {
    this.options = options;
    this.approvals = new ToolApprovals(options.emit);
  }

  pending(): Approval[] {
    return this.approvals.list();
  }

  cancelAll(): void {
    this.approvals.cancelAll();
  }

  async authorize(
    request: HostToolRequest,
    scope: ToolCallScope,
    signal: AbortSignal | undefined
  ): Promise<HostToolDecision> {
    const { workId } = scope;
    if (request.toolName === generateImageToolName) {
      return this.authorizeImageGenerationCall(request, scope, signal);
    }
    const mcpDecision = await this.authorizeMcp(request, workId, scope.mcp, signal);
    if (mcpDecision) return mcpDecision;
    // 原生文件工具在工作目录、已启用技能目录及当前会话附件目录内不逐次询问，其余路径先匹配本机规则，未命中则由作者授权。
    const fsRead = await inspectFsReadTarget(request.toolName, request.input, request.cwd);
    if (fsRead) {
      if (
        fsRead.inCwd ||
        (fsRead.target !== undefined &&
          (scope.allowsSkillTarget(fsRead.target) || (await scope.allowsAttachmentTarget?.(fsRead.target))))
      )
        return { allow: true };
      if (this.permitted({ sessionId: request.sessionId, workId, target: fsRead.target })) return { allow: true };
    }
    return this.approvals.enqueue(
      {
        ...request,
        workId,
        target: fsRead?.target,
        remember: fsRead?.remember && { ...fsRead.remember, allowWork: workId !== null }
      },
      signal
    );
  }

  /** 处理作者对一条授权请求的决定；选择记住时先保存规则，再放行其他已被这条规则覆盖的等待请求。 */
  async approve(input: {
    id: string;
    allow: boolean;
    scope?: ApprovalScope;
    mcpTarget?: McpApprovalRememberTarget;
  }): Promise<void> {
    const pending = this.approvals.peek(input.id);
    if (!pending) throw new Error('授权请求已结束，请查看当前状态');
    if (!input.allow) {
      this.approvals.finish(input.id, { allow: false });
      return;
    }
    const scope = input.scope ?? 'once';
    if (scope !== 'once') {
      const remember = pending.value.remember;
      if (!remember) throw new Error('该调用仅支持单次允许');
      let ruleScope: ToolPermissionScope = { kind: 'session', sessionId: pending.value.sessionId };
      if (scope === 'work') {
        if (!remember.allowWork || !pending.workId || !this.options.workExists(pending.workId)) {
          throw new Error('当前会话不支持保存作品级授权');
        }
        ruleScope = { kind: 'work', workId: pending.workId };
      }
      const draft: ToolPermissionDraft =
        remember.capability === 'fs_read'
          ? { scope: ruleScope, capability: 'fs_read', path: remember.path, pathKind: remember.pathKind }
          : {
              scope: ruleScope,
              // SAFETY: MCP 的记住选项只由 authorizeMcp 生成，同时带有调用目标。
              ...mcpServerIdentity(pending.mcp!.server),
              ...(input.mcpTarget !== 'server' && { toolName: pending.mcp!.toolName })
            };
      const isPending = () => this.approvals.has(input.id);
      let added: boolean;
      try {
        added = await this.options.rules.addToolPermission(draft, isPending);
      } catch (cause) {
        if (!isPending()) return;
        throw new Error(
          `授权规则未保存，工具尚未执行。请重试或仅允许此次。${cause instanceof Error ? cause.message : String(cause)}`,
          { cause }
        );
      }
      if (added) this.options.onRulesChanged();
      else if (!isPending()) return;
      // 规则提交后，取消只结束原调用。其余仍在等待的请求按当前规则放行。
      this.approvals.allowMatching(entry => this.permitted({ ...entry, sessionId: entry.value.sessionId }));
      return;
    }
    if (!this.approvals.finish(input.id, { allow: true })) throw new Error('授权请求已结束，请查看当前状态');
  }

  /**
   * 校验 generate_image 调用：
   * 1. 先检查会话/全局生图总开关，未开启直接拒绝（不弹授权卡、不触发上游请求）；
   * 2. 仅 referencePaths 指向工作目录、已启用技能目录及当前会话附件目录之外时，逐条走 fs_read 授权卡片。
   */
  private async authorizeImageGenerationCall(
    request: HostToolRequest,
    scope: ToolCallScope,
    signal: AbortSignal | undefined
  ): Promise<HostToolDecision> {
    const policy = scope.authorizeImageGeneration
      ? await scope.authorizeImageGeneration()
      : ({ allow: false, reason: '当前宿主未启用 Agent 图像生成' } satisfies HostToolDecision);
    if (!policy.allow) return policy;

    const rawPaths = (request.input as { referencePaths?: unknown } | null)?.referencePaths;
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) return { allow: true };

    const { workId } = scope;
    const approvedOnce = new Set<string>();

    for (const rawPath of rawPaths) {
      const inspected = await inspectFsReadPath(rawPath, request.cwd, {
        requireNonEmpty: true,
        defaultFileIfMissing: true
      });
      if (
        inspected.inCwd ||
        (inspected.target !== undefined &&
          (scope.allowsSkillTarget(inspected.target) || (await scope.allowsAttachmentTarget?.(inspected.target))))
      ) {
        continue;
      }
      if (this.permitted({ sessionId: request.sessionId, workId, target: inspected.target })) {
        continue;
      }
      if (inspected.target && approvedOnce.has(inspected.target)) {
        continue;
      }
      const decision = await this.approvals.enqueue(
        {
          ...request,
          input: { path: typeof rawPath === 'string' ? rawPath : String(rawPath ?? '') },
          workId,
          target: inspected.target,
          remember: inspected.remember && { ...inspected.remember, allowWork: workId !== null }
        },
        signal
      );
      if (!decision.allow) return decision;
      if (inspected.target) approvedOnce.add(inspected.target);
    }

    return { allow: true };
  }

  /** 本机会话／作品规则是否已放行这次调用。 */
  private permitted(entry: Pick<PendingApprovalEntry, 'workId' | 'target' | 'mcp'> & { sessionId: string }): boolean {
    const rules = this.options.rules.permissionsFor(entry.sessionId, entry.workId);
    const { mcp, target } = entry;
    if (mcp) return rules.some(rule => matchesMcpPermission(rule, mcp));
    return (
      target !== undefined && rules.some(rule => rule.capability === 'fs_read' && matchesFsReadPermission(rule, target))
    );
  }

  /**
   * MCP 调用按实际访问的服务逐台授权；不是 MCP 调用时返回 undefined。
   * 等待作者期间配置可能变化，每次批准后重新取目标；身份指纹变了的服务要重新询问。
   */
  private async authorizeMcp(
    request: HostToolRequest,
    workId: string | null,
    bridge: SessionMcpBridge,
    signal: AbortSignal | undefined
  ): Promise<HostToolDecision | undefined> {
    const once = new Set<string>();
    const key = ({ server, toolName }: McpCallTarget) => `${server.nodeKey}\0${server.fingerprint}\0${toolName}`;
    for (;;) {
      const targets = await bridge.targets(request.toolName, request.input);
      if (!targets) return undefined;
      const pending = targets.find(
        mcp => !once.has(key(mcp)) && !this.permitted({ sessionId: request.sessionId, workId, mcp })
      );
      if (!pending) return { allow: true };
      const decision = await this.approvals.enqueue(
        {
          ...request,
          workId,
          mcp: pending,
          remember: {
            capability: 'mcp',
            serverScope: pending.server.definedIn,
            serverName: pending.server.name,
            toolLabel: pending.toolName,
            allowWork: workId !== null
          }
        },
        signal
      );
      if (!decision.allow) return decision;
      once.add(key(pending));
    }
  }
}
