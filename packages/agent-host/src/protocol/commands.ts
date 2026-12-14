import type { RpcClient, RpcCommand, RpcPacket, RpcReply, RpcRequest } from '@chaptale/contracts';
import type {
  CleanupFailure,
  Entry,
  ImportWorkPackageInput,
  RestoreWorkSnapshotInput,
  Work,
  WorkImportResult,
  WorkReplacement
} from '@chaptale/creation/contracts';

import type {
  BranchView,
  ChatAttachment,
  ChatEntryReference,
  ChatMessage,
  EditorContext,
  HistoryItem,
  HistorySearchScope,
  HistorySearchSession,
  MessageAttachmentInput,
  NestedToolView,
  QueuedDelivery,
  QueuedMessage,
  RetryState,
  SessionNoticeLevel,
  SessionUsage,
  SessionView
} from './conversation.ts';
import type {
  ImageGenerationSettingsSave,
  ImageGenerationSettingsView,
  ManualImageGenerationInput,
  SaveGeneratedImageInput,
  StagedGeneratedImage,
  TestImageProfileInput,
  TestImageProfileResult
} from './images.ts';
import type {
  AgentInstructions,
  EditMode,
  InstructionPreset,
  InstructionSelection,
  NamedInstructions
} from './instructions.ts';
import type { ManagedMcpSnapshot, McpConfigScope, McpSelectableExposure, McpServerFormConfig } from './mcp.ts';
import type { DiscoveredModel, ModelChoice, ModelDiscovery, ModelRef, ProviderSave, ProviderView } from './models.ts';
import type { Approval, ApprovalScope, McpApprovalRememberTarget, ToolPermission } from './permissions.ts';
import type { EmbeddingSettingsSave, EmbeddingSettingsView, VectorIndexStatus } from './retrieval.ts';
import type { ManagedSkillView, ManagedSkillsSnapshot, SessionSkillItem, SkillScope } from './skills.ts';

/** 本机应用设置；不进入作品备份。 */
export interface HostSettings {
  defaultInstructions: AgentInstructions;
  editorInstructions: AgentInstructions;
  namedInstructions: NamedInstructions[];
  defaultMode: EditMode;
  /** 作者最近一次选择的模型（新建会话或会话中切换），新会话沿用；可能已从配置中删除。 */
  lastModel: ModelRef | null;
  lastEditorModel: ModelRef | null;
  /** 作者主动记住的会话级与作品级本机工具放行规则。 */
  toolPermissions: ToolPermission[];
}

export interface HostState {
  cursor: number;
  settings: HostSettings;
  models: ModelChoice[];
  sessions: SessionView[];
  approvals: Approval[];
  tools: string[];
}

export interface HostCommands {
  state: { input: undefined; output: HostState };
  /**
   * instructions 省略时复制全局默认指令。workId 非空时会话归入该作品，以作品文件目录为工作目录；
   * 为 null 时使用应用的空工作目录。
   */
  create: {
    input: { model: ModelRef; instructions?: InstructionSelection; mode?: EditMode; workId: string | null };
    output: string;
  };
  /** 工作目录按历史文件所在目录对应的作品确定。 */
  open: { input: { file: string }; output: string };
  /**
   * 把未归属会话的历史文件移入作品目录：会话在运行则拒绝；已打开的会话先关闭，移动后重新打开并返回其句柄，
   * 未打开时返回 null。尚未写盘的新会话不能归入。
   */
  assignSession: { input: { sessionId: string; workId: string }; output: string | null };
  prompt: {
    input: {
      id: string;
      text: string;
      editorContext?: EditorContext;
      references?: ChatEntryReference[];
      attachments?: MessageAttachmentInput[];
      delivery?: QueuedDelivery;
    };
    output: void;
  };
  /** 撤回一条尚未被模型读取的排队消息；若已被模型消费则返回 null。 */
  dequeue: { input: { id: string; delivery: QueuedDelivery; index: number }; output: QueuedMessage | null };
  /** 基于目标作者消息在原生会话树原地分叉并重发；有未处理待审修改时需 discardPending 确认撤回。 */
  editMessage: {
    input: {
      id: string;
      entryId: string;
      text: string;
      editorContext?: EditorContext;
      references?: ChatEntryReference[];
      attachments?: MessageAttachmentInput[];
      discardPending?: boolean;
    };
    output: void;
  };
  /** 定位已打开会话（含只读与备份历史）中的附件原件路径，供平台读取预览或打开。 */
  locateAttachment: {
    input: { id: string; attachmentId: string };
    output: ChatAttachment & { path: string };
  };
  /** 切换到原生会话树的另一分支叶子；有未处理待审修改时需 discardPending 确认撤回。 */
  switchBranch: { input: { id: string; leafId: string; discardPending?: boolean }; output: void };
  cancel: { input: { id: string }; output: void };
  compact: { input: { id: string }; output: void };
  dismissError: { input: { id: string }; output: void };
  close: { input: { id: string }; output: void };
  /** 一条历史与其附件打包成一个待清理目录。未能删除的会话留在历史中，与平台清理失败分开报告。 */
  deleteSessions: {
    input: { sessionIds: string[] };
    output: {
      files: string[];
      failures: { sessionId: string; title: string; message: string }[];
      cleanupFailures?: CleanupFailure[];
    };
  };
  /** 只列出已删除但仍待平台清理的目录，不执行清理。 */
  listSessionCleanup: { input: undefined; output: string[] };
  /** 作者手动重试，由宿主重新枚举，不接收界面指定的路径。 */
  retrySessionCleanup: { input: undefined; output: { files: string[]; cleanupFailures?: CleanupFailure[] } };
  /** 把作品移入作品库回收站：属于它的会话在运行则拒绝，已打开的会话先关闭；会话归属保留。 */
  trashWork: { input: { commandId: string; workId: string }; output: Work };
  /** 永久删除回收站中的作品；files 含作品目录与其会话目录，由平台移入回收站。 */
  purgeWork: {
    input: { commandId: string; workId: string };
    output: { files: string[]; cleanupFailures?: CleanupFailure[] };
  };
  /** 导入作品包；覆盖已有作品时属于它的会话在运行则拒绝，已打开的会话随后关闭。files 由平台移入回收站。 */
  importWorkPackage: { input: ImportWorkPackageInput; output: WorkImportResult };
  /** 换回导入前快照或找回中断前的原目录，会话规则同覆盖导入。files 由平台移入回收站。 */
  restoreWorkSnapshot: { input: RestoreWorkSnapshotInput; output: WorkReplacement };
  model: { input: { id: string; model: ModelRef }; output: void };
  approve: {
    input: { id: string; allow: boolean; scope?: ApprovalScope; mcpTarget?: McpApprovalRememberTarget };
    output: void;
  };
  revokeToolPermission: { input: { id: string }; output: void };
  /** 只读历史不能重命名。 */
  rename: { input: { id: string; name: string }; output: void };
  /** 枚举宿主管理目录中的全部原生历史，业务归属由应用层筛选。 */
  history: { input: undefined; output: HistoryItem[] };
  /**
   * 搜索范围内会话的作者消息与 Agent 回复：先把历史文件新增的内容补进会话索引，再查询。
   * 结果按会话的最近活动排列，全部会话合计最多列出 200 条命中。
   * 范围内有还没进索引的历史文件时，补索引前后各发一次 history-index 事件。
   */
  searchHistory: { input: { query: string; scope: HistorySearchScope }; output: HistorySearchSession[] };
  /** 从历史文件现读经过 entryId 的分支，直到它最新的叶子；只读，不改变已打开会话的分支。 */
  viewBranch: { input: { file: string; entryId: string }; output: BranchView };
  providers: { input: undefined; output: ProviderView[] };
  /** 正在生成内容的模型不能被移除。 */
  saveProvider: { input: ProviderSave; output: void };
  deleteProvider: { input: { id: string }; output: void };
  discoverModels: { input: ModelDiscovery; output: DiscoveredModel[] };
  instructions: { input: { id: string; entries: AgentInstructions }; output: void };
  mode: { input: { id: string; mode: EditMode }; output: void };
  /** entries 为 null 时恢复对应内置值。 */
  defaultInstructions: { input: { preset?: InstructionPreset; entries: AgentInstructions | null }; output: void };
  /** 按名称保存；同名时覆盖，不影响已有会话。 */
  namedInstructions: { input: NamedInstructions; output: void };
  deleteNamedInstructions: { input: { name: string }; output: void };
  defaultMode: { input: { mode: EditMode }; output: void };
  /** 扫描全局与可选作品目录下的 Skills 及其启停状态与格式告警。 */
  listSkills: { input: { workId: string | null }; output: ManagedSkillsSnapshot };
  /** 切换全局或作品级指定技能的启停状态。 */
  setSkillEnabled: {
    input: { scope: SkillScope; workId: string | null; name: string; enabled: boolean };
    output: ManagedSkillsSnapshot;
  };
  /** 在全局或作品技能目录下新建标准 SKILL.md 模板。 */
  createSkill: {
    input: {
      scope: SkillScope;
      workId: string | null;
      name: string;
      description: string;
      disableModelInvocation?: boolean;
    };
    output: { skill: ManagedSkillView; snapshot: ManagedSkillsSnapshot };
  };
  /** 导入外部技能文件夹或单个 .md 文件到全局或作品技能目录。 */
  importSkill: {
    input: { scope: SkillScope; workId: string | null; sourcePath: string };
    output: { imported: string[]; snapshot: ManagedSkillsSnapshot };
  };
  /** 移除指定技能并暂存待回收目录，files 由平台移入系统回收站。 */
  removeSkill: {
    input: { scope: SkillScope; workId: string | null; filePath: string };
    output: { files: string[]; snapshot: ManagedSkillsSnapshot };
  };
  /** 查询指定打开会话当前可用的已启用技能（含仅手动调用项），供输入框 `/` 补全。 */
  sessionSkills: { input: { id: string }; output: SessionSkillItem[] };
  /** 读取全局与可选作品级 mcp.json 文本、校验错误及当前共享连接状态。 */
  getMcpState: { input: { workId: string | null }; output: ManagedMcpSnapshot };
  /** 校验并保存全局或作品级 mcp.json 文本，立即刷新受影响连接。 */
  saveMcpConfig: {
    input: { scope: McpConfigScope; workId: string | null; json: string };
    output: ManagedMcpSnapshot;
  };
  /** 在全局或作品级 mcp.json 中快速切换服务启停或三档暴露方式。 */
  patchMcpServer: {
    input: {
      targetScope: McpConfigScope;
      workId: string | null;
      name: string;
      enabled?: boolean;
      exposure?: McpSelectableExposure;
    };
    output: ManagedMcpSnapshot;
  };
  /** 以表单结构新建或更新全局/作品级 mcp.json 中的单台服务，编辑时无损保留未管理的原生字段。 */
  saveMcpServer: {
    input: {
      scope: McpConfigScope;
      workId: string | null;
      name: string;
      mode: 'create' | 'edit';
      config: McpServerFormConfig;
    };
    output: ManagedMcpSnapshot;
  };
  /** 从全局或作品级 mcp.json 中删除指定服务，立即断开连接并清理本机 OAuth 凭据。 */
  deleteMcpServer: {
    input: { scope: McpConfigScope; workId: string | null; name: string };
    output: ManagedMcpSnapshot;
  };
  /** 清除作品级 mcp.json 中对某台全局服务的轻量覆盖，恢复跟随全局配置。 */
  resetMcpWorkOverride: {
    input: { workId: string; name: string };
    output: ManagedMcpSnapshot;
  };
  /** 立即断开并重新连接指定服务。 */
  reconnectMcpServer: { input: { workId: string | null; name: string }; output: ManagedMcpSnapshot };
  /** 发起远程 MCP 的 OAuth 2.1 登录（可刷新既有令牌时直接完成，否则返回浏览器授权地址）。 */
  startMcpSignIn: {
    input: { workId: string | null; name: string };
    output: { authorized: boolean; authorizationUrl?: string; snapshot: ManagedMcpSnapshot };
  };
  /** 当浏览器无法回跳本机端口时，提交地址栏重定向 URL 完成 OAuth 换牌。 */
  submitMcpRedirectUrl: {
    input: { workId: string | null; name: string; redirectUrl: string };
    output: ManagedMcpSnapshot;
  };
  /** 取消正在等待回调的 OAuth 登录。 */
  cancelMcpSignIn: { input: { workId: string | null; name: string }; output: ManagedMcpSnapshot };
  /** 清除指定服务已保存的 OAuth 凭据并断开连接。 */
  signOutMcpServer: { input: { workId: string | null; name: string }; output: ManagedMcpSnapshot };
  /** 检索服务设置；还没有设置时为 null。 */
  embeddingSettings: { input: undefined; output: EmbeddingSettingsView | null };
  /** 保存检索服务设置，并停止正在建立的向量索引。 */
  saveEmbeddingSettings: { input: EmbeddingSettingsSave; output: EmbeddingSettingsView };
  /** 按表单中的设置发送一段固定的短文字，返回服务给出的向量维度。 */
  testEmbedding: { input: EmbeddingSettingsSave; output: { dimensions: number } };
  vectorIndex: { input: { workId: string }; output: VectorIndexStatus };
  /**
   * 在后台为还没算的段落计算向量，进度经 vector-index 事件送达；已经算好的段落不重算。
   * rebuild 为 true 时先清空已有索引；索引用的是另一个模型或维度时必须重建。
   */
  buildVectorIndex: { input: { workId: string; rebuild: boolean }; output: VectorIndexStatus };
  /** 停止建立，保留已经算好的段落。 */
  cancelVectorIndex: { input: { workId: string }; output: VectorIndexStatus };
  /** 读取脱敏后的图像生成全局设置与档案列表（不含明文 apiKey）。 */
  getImageGenerationSettings: { input: undefined; output: ImageGenerationSettingsView };
  /** 校验并保存图像生成设置，自动同步本机已打开会话的生图工具可用状态。 */
  saveImageGenerationSettings: { input: ImageGenerationSettingsSave; output: ImageGenerationSettingsView };
  /** 轻量探测单个生图档案连通性或发现本地模型列表（不触发计费生图）。 */
  testImageProfile: { input: TestImageProfileInput; output: TestImageProfileResult };
  /** 在手动生图面板发起单次生图，结果写入作品本机暂存区。 */
  generateImageManual: { input: ManualImageGenerationInput; output: StagedGeneratedImage[] };
  /** 按 requestId 中止进行中的手动生图请求（ComfyUI 会同步发送 /interrupt）。 */
  cancelImageGeneration: { input: { requestId: string }; output: boolean };
  /** 列出指定作品本机暂存区内的手动生图记录（最新在前）。 */
  listStagedImages: { input: { workId: string }; output: StagedGeneratedImage[] };
  /** 定位作品本机暂存区内的单张图片文件，供桌面主进程流式读盘预览。 */
  locateStagedImage: {
    input: { workId: string; imageId: string };
    output: { item: StagedGeneratedImage; path: string };
  };
  /** 删除作品暂存区中的单张图片及其磁盘文件。 */
  deleteStagedImage: { input: { workId: string; imageId: string }; output: boolean };
  /** 清空作品暂存区中尚未归档到资料树的图片，返回删除数量。 */
  clearUnarchivedStagedImages: { input: { workId: string }; output: number };
  /** 将暂存区或会话附件中的生成图原子归档到作品资料树，并写入 image_generations 溯源。 */
  saveGeneratedImage: { input: SaveGeneratedImageInput; output: Entry };
  /** 设置或清除单会话 Agent 生图开关覆写（null 恢复跟随全局设置）。 */
  setSessionImageGeneration: { input: { id: string; enabled: boolean | null }; output: void };
}

export type HostCommand = RpcCommand<HostCommands>;

export type HostChange =
  | { kind: 'session'; session: SessionView }
  | { kind: 'message'; id: string; index: number; message: ChatMessage }
  | { kind: 'delta'; id: string; index: number; field: 'text' | 'thinking'; text: string }
  | { kind: 'tool'; id: string; index: number; parentCallId: string; call: NestedToolView }
  | { kind: 'queue'; id: string; queued: QueuedMessage[] }
  | {
      kind: 'running';
      id: string;
      running: boolean;
      compacting: boolean;
      error?: string;
      noticeLevel?: SessionNoticeLevel;
      retrying?: RetryState;
    }
  | { kind: 'usage'; id: string; usage: SessionUsage }
  | { kind: 'closed'; id: string }
  | { kind: 'approval'; approval: Approval }
  | { kind: 'approval-closed'; id: string }
  | { kind: 'models'; models: ModelChoice[] }
  | { kind: 'settings'; settings: HostSettings }
  | { kind: 'mcp' }
  /** 会话索引开始、结束读入新的历史文件。 */
  | { kind: 'history-index'; building: boolean }
  /** 向量索引建立的进度，以及建立完成、失败或停止后的状态。 */
  | { kind: 'vector-index'; status: VectorIndexStatus }
  /** 图像生成全局设置与档案列表变化。 */
  | { kind: 'image-settings'; settings: ImageGenerationSettingsView }
  /** 指定作品的手动生图暂存区内容变化。 */
  | { kind: 'staged-images'; workId: string };

export type HostEvent = HostChange & { cursor: number };

export type HostRequest = RpcRequest<HostCommands>;

export type HostReply = RpcReply;

export type HostPacket = RpcPacket<HostEvent>;

export type AgentClient = RpcClient<HostCommands, HostEvent>;
