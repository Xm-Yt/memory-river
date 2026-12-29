import type { DeletionIndex } from './deletions.js';
import type { JudgeCallback, JudgeRiverTurnResult, LegacyJudgeCallback } from './judge.js';
import type {
  RecallMode,
  RecallTributariesResult,
  RecalledTributaryItem,
  RerankRecallMetadata,
  RiverEmbeddingFunction,
  SemanticRecallMetadata,
  SemanticRecallOptions,
} from './recall.js';
import type { Tributary } from './store.js';

export declare const VALID_RIVER_MODES: Set<RiverMode>;
export declare const MAX_RECENT_WINDOW_ANCHORS: number;
export declare const STATIC_SYSTEM_SECTION_NAMES: ReadonlySet<string>;
export declare const RECENT_CHAR_BUDGET: number;
export declare const RECENT_CHAR_LOW_WATER: number;
export declare const RECENT_CHAR_HIGH_WATER: number;

export type RiverMode = RecallMode;

export interface RiverModeFileData {
  mode?: RiverMode | string;
  semantic?: RiverMode | string;
  semanticTimeoutMs?: number;
  semanticTCos?: number;
  semanticTCosMid?: number;
  semanticMarginMin?: number;
  semanticTFinal?: number;
  rerank?: RiverMode | string;
  rerankThreshold?: number;
  rerankTimeoutMs?: number;
  rerankPreCos?: number;
  rerankTopK?: number;
  coldArchive?: RiverMode | string;
  supersede?: RiverMode | string;
  coldPreCos?: number;
  coldTopK?: number;
  coldRerankThreshold?: number;
  coldMaxItems?: number;
  [key: string]: unknown;
}

export interface RiverModeConfig {
  file: string;
  parsed: RiverModeFileData | null;
}

export interface RiverModeLookupOptions {
  dataDir?: string;
  modeFile?: string;
  modeConfig?: RiverModeConfig;
  env?: Record<string, string | undefined>;
}

export interface RiverSemanticConfig {
  /** Resolved from the mode file, then RIVER_SEMANTIC, then shadow. */
  semanticMode: RiverMode;
  timeoutMs?: number;
  tCos?: number;
  tCosMid?: number;
  marginMin?: number;
  tFinal?: number;
}

export interface RiverSupersedeConfig {
  /** Resolved from the mode file, then RIVER_SUPERSEDE, then shadow. */
  supersedeMode: RiverMode;
}

export interface RiverRerankConfig {
  rerankMode: RiverMode;
  threshold?: number;
  timeoutMs?: number;
  preCos?: number;
  topK?: number;
}

export interface RiverColdArchiveConfig {
  coldMode: RiverMode;
  preCos: number;
  topK: number;
  rerankThreshold: number;
  maxItems: number;
  rerankTimeoutMs?: number;
}

export interface EnsureRiverInitializedResult {
  initialized: boolean;
  alreadyExists: boolean;
  count: number;
  stateFile: string;
  loadedFrom?: string;
  reason?: string;
}

export interface TodayTopTributary {
  id: string;
  date: string;
  line: string;
}

export interface ComposeRiverAttachment {
  attachmentId: string;
  kind?: string;
  name?: string;
}

export interface ComposeRiverHistoryStore {
  readToday?(conversation: string): Promise<Array<Record<string, unknown>>>;
  listDates?(conversation: string): Promise<string[]>;
  [key: string]: unknown;
}

export interface ComposeRiverColdArchiveOptions {
  mode?: RiverMode;
  modeFile?: string;
  preCos?: number;
  topK?: number;
  rerankThreshold?: number;
  maxItems?: number;
  rerankTimeoutMs?: number;
  embedFn?: RiverEmbeddingFunction;
  fetchFn?: typeof fetch;
  apiKey?: string;
  env?: Record<string, string | undefined>;
}

export type ComposeRiverSectionPlacement = 'before-recent' | 'prefix' | 'after-recent' | 'dynamic' | 'after-recall';

export interface ComposeRiverSection {
  name: string;
  body: string;
  chars?: number;
  trimable?: boolean;
  static?: boolean;
  priority?: number;
  placement?: ComposeRiverSectionPlacement;
  heading?: string;
  rows?: Array<Record<string, unknown>>;
  reflectionRules?: unknown[];
  [key: string]: unknown;
}

export interface ComposeRiverSystemLayout {
  staticSystemPrompt: string;
  dynamicSystemPrompt: string;
  userTurnPrompt: string;
}

export interface ComposeRiverHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface HotColdGateOptions {
  conversation?: string;
  presentedHotItems?: RecalledTributaryItem[];
  recalledIds?: Set<string> | string[] | null;
  totalHotCount?: number | null;
  todayTopIds?: Set<string>;
  deletionIndex?: DeletionIndex | null;
  semantic?: SemanticRecallMetadata | null;
  highBandIds?: string[] | null;
  rerank?: RerankRecallMetadata | null;
}

export interface HotColdGateResult {
  hasHotHit: boolean;
  wouldSkipCold: boolean;
  reason: string;
  strongHotCount: number;
  presentableHotCount: number;
  totalHotCount: number;
  highBandActive: boolean;
  rerankActive: boolean;
}

export interface ComposeRiverSectionProviderContext {
  conversation: string;
  isOwner: boolean;
  isDesktop: boolean;
  slug: string;
  text: string;
  sceneText: string;
  blind: boolean;
  probe: boolean;
  nowMs: number;
  dataDir: string;
  personaDir: string;
  memoryRoot: string;
  riverRoot: string;
  modeConfig: RiverModeConfig;
  historyItems: Array<Record<string, unknown>>;
  currentAttachments: ComposeRiverAttachment[];
  currentMessageIds: string[];
  deletionIndex: DeletionIndex | null;
  retrievalBudget: unknown;
  env: Record<string, string | undefined>;
}

export type ComposeRiverSectionProviderResult =
  | ComposeRiverSection
  | ComposeRiverSection[]
  | null
  | undefined
  | false;

export type ComposeRiverSectionProviderFn = (
  context: ComposeRiverSectionProviderContext,
) => ComposeRiverSectionProviderResult | Promise<ComposeRiverSectionProviderResult>;

export interface ComposeRiverSectionProviderObject {
  name?: string;
  placement?: ComposeRiverSectionPlacement;
  priority?: number;
  provide: ComposeRiverSectionProviderFn;
}

export type ComposeRiverSectionProvider =
  | ComposeRiverSectionProviderFn
  | ComposeRiverSectionProviderObject;

export interface ComposeRiverOptions {
  conversation?: string;
  isOwner?: boolean;
  text?: string;
  sceneText?: string;
  blind?: boolean;
  probe?: boolean;
  currentAttachments?: ComposeRiverAttachment[];
  currentMessageIds?: string[];
  nowMs?: number;
  dataDir?: string;
  personaDir?: string;
  memoryRoot?: string;
  riverRoot?: string;
  modeFile?: string;
  modeConfig?: RiverModeConfig;
  store?: ComposeRiverHistoryStore;
  logUsage?: (composed: ComposeRiverResult) => Promise<void> | void;
  toolsTokens?: number;
  inputBudgetTokens?: number;
  payloadLimitTokens?: number;
  nowMark?: string;
  coldArchiveOptions?: ComposeRiverColdArchiveOptions;
  retrievalDeadlineMs?: number;
  hotSemanticOptions?: SemanticRecallOptions;
  sectionProviders?: ComposeRiverSectionProvider[];
  historyFilter?: ((items: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) | null;
  speakerFor?: ((conversation: string, row: Record<string, unknown>, isOwner?: boolean) => string) | null;
  nativeHistory?: boolean;
  staticSectionNames?: Iterable<string> | null;
  scheduleRecallStats?: (task: () => Promise<unknown> | unknown) => Promise<unknown> | unknown;
  env?: Record<string, string | undefined>;
}

export interface ComposeRiverResult {
  conversation: string;
  prompt: string;
  systemLayout?: ComposeRiverSystemLayout;
  historyMessages?: ComposeRiverHistoryMessage[];
  sections: Array<{ name: string; chars: number }>;
  reflectionRules: unknown[];
  budget: {
    tokens: number;
    limit: number;
    dropped: string[];
    capped: string[];
    expanded: Record<string, unknown>;
    over: boolean;
  };
  memory: {
    ok: boolean;
    contextSources: unknown[];
    hits: number;
    sources: string[];
    actualSources: string[];
    actualHits: Array<{
      source: string;
      messageId: string | null;
      sourceConversation: string | null;
      workingFocus: boolean;
    }>;
    omitted: number;
    total: number;
    workingMemory: {
      recall: null;
      update: { ok: boolean; skipped: string };
    };
  };
  memoryChain: Record<string, unknown>;
  recent: number;
  river: {
    mode: 'active';
    items: RecalledTributaryItem[];
    prompt: string;
    injectedRecallIds: string[];
    retrievalDeadlineMs: number;
    metaFiltered: boolean;
    skippedReason?: string;
    degraded?: boolean;
    stateError?: string;
    semantic?: SemanticRecallMetadata;
    rerank?: RerankRecallMetadata;
    coldArchive?: Record<string, unknown>;
  };
}

export interface RunRiverPostTurnOptions {
  source?: string;
  conversation?: string;
  turnId?: string;
  messageId?: string;
  userText?: string;
  assistantText?: string;
  composed?: Partial<ComposeRiverResult> | null;
  nowMs?: number;
  dataDir?: string;
  riverRoot?: string;
  modeFile?: string;
  env?: Record<string, string | undefined>;
  llmJudge?: JudgeCallback;
  allowAutoDamp?: boolean;
  allowAutoSupersede?: boolean;
  scheduleRecallStats?: (task: () => Promise<unknown> | unknown) => Promise<unknown> | unknown;
}

export interface RunRiverPostTurnResult {
  ok: boolean;
  mode?: RiverMode | string;
  dryRun?: boolean;
  skipped?: string;
  degraded?: boolean;
  degradedReason?: string;
  error?: string;
  auditFile?: string;
  decisionFile?: string;
  recallRes?: RecallTributariesResult;
  judgeRes?: JudgeRiverTurnResult | (Pick<JudgeRiverTurnResult,
    'wouldDamp' | 'wouldRecall' | 'wouldSupersede' | 'rejected' | 'promoteCandidates' | 'notes'
  > & { ok: true; dryRun: true; degraded: false; superseded?: never });
}

export declare function isMemorySeekingQuery(text?: string): boolean;

export declare function resetRecentWindowAnchors(): void;

export declare function drainPendingRecallStats(): Promise<void>;

export declare function classifyHotColdGate(options?: HotColdGateOptions): HotColdGateResult;

export declare function resolveSectionProviders(
  sectionProviders: ComposeRiverSectionProvider[] | undefined,
  context: ComposeRiverSectionProviderContext,
): Promise<{
  'before-recent': ComposeRiverSection[];
  'after-recent': ComposeRiverSection[];
  'after-recall': ComposeRiverSection[];
}>;

export declare function readRiverModeConfig(options?: {
  dataDir?: string;
  modeFile?: string;
  env?: Record<string, string | undefined>;
}): RiverModeConfig;

export declare function getRiverMode(options?: RiverModeLookupOptions): RiverMode;

export declare function getRiverSemanticConfig(
  options?: RiverModeLookupOptions,
): RiverSemanticConfig;

export declare function getRiverSupersedeConfig(
  options?: RiverModeLookupOptions,
): RiverSupersedeConfig;

export declare function getRiverRerankConfig(
  options?: RiverModeLookupOptions,
): RiverRerankConfig;

export declare function getRiverColdArchiveConfig(
  options?: RiverModeLookupOptions,
): RiverColdArchiveConfig;

export declare function resolveProductionRiverRoot(options?: {
  root?: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
}): string;

export declare function ensureRiverInitialized(
  root?: string,
  options?: {
    seedsPath?: string;
    dataDir?: string;
    env?: Record<string, string | undefined>;
  },
): Promise<EnsureRiverInitializedResult>;

export declare function initializeRiverAtStartup(options?: {
  dataDir?: string;
  root?: string;
  modeFile?: string;
  seedsPath?: string;
  env?: Record<string, string | undefined>;
}): Promise<EnsureRiverInitializedResult | { initialized: false; reason: 'mode_off' }>;

export declare function readTodayTopTributaries(options: {
  root?: string;
  conversation: string;
  nowMs?: number;
  limit?: number;
  snapshot?: Tributary[];
  deletionIndex?: DeletionIndex | null;
  deletionRoot?: string;
}): Promise<TodayTopTributary[]>;

export declare function composeRiver(options?: ComposeRiverOptions): Promise<ComposeRiverResult>;

export declare function runRiverPostTurn(
  options?: RunRiverPostTurnOptions,
): Promise<RunRiverPostTurnResult>;
export declare function runRiverPostTurn(
  options: Omit<RunRiverPostTurnOptions, 'llmJudge'> & { llmJudge: LegacyJudgeCallback },
): Promise<RunRiverPostTurnResult>;
