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

export interface ComposeRiverOptions {
  conversation?: string;
  isOwner?: boolean;
  text?: string;
  sceneText?: string;
  blind?: boolean;
  probe?: boolean;
  currentAttachments?: ComposeRiverAttachment[];
  currentSticker?: { file?: string; name?: string } | null;
  currentMessageIds?: string[];
  nowMs?: number;
  dataDir?: string;
  personaDir?: string;
  memoryRoot?: string;
  riverRoot?: string;
  modeFile?: string;
  modeConfig?: RiverModeConfig;
  store?: ComposeRiverHistoryStore;
  loadStickerCatalog?: (limit: number, text: string) => Promise<{ total: number; lines?: string[]; more: number } | null>;
  readStickerSettings?: () => { selectionPrompt?: string };
  logUsage?: (composed: ComposeRiverResult) => Promise<void> | void;
  toolsTokens?: number;
  inputBudgetTokens?: number;
  payloadLimitTokens?: number;
  nowMark?: string;
  coldArchiveOptions?: ComposeRiverColdArchiveOptions;
  retrievalDeadlineMs?: number;
  hotSemanticOptions?: SemanticRecallOptions;
  momentsHelper?: Record<string, unknown> | null;
  skillTools?: Record<string, unknown> | null;
  reflectionEngine?: Record<string, unknown> | null;
}

export interface ComposeRiverResult {
  conversation: string;
  prompt: string;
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
  llmJudge?: JudgeCallback;
  allowAutoDamp?: boolean;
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
    'wouldDamp' | 'wouldRecall' | 'rejected' | 'promoteCandidates' | 'notes'
  > & { ok: true; dryRun: true; degraded: false; superseded?: never; wouldSupersede?: never });
}

export declare function isMemorySeekingQuery(text?: string): boolean;

export declare function resetRecentWindowAnchors(): void;

export declare function readRiverModeConfig(options?: {
  dataDir?: string;
  modeFile?: string;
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
  },
): Promise<EnsureRiverInitializedResult>;

export declare function initializeRiverAtStartup(options?: {
  dataDir?: string;
  root?: string;
  modeFile?: string;
  seedsPath?: string;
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
