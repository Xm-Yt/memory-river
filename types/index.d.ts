import type {
  BOUNDARY_ERROR_CODES,
  BoundaryErrorCode,
  ForgetMemoryOptions,
  ForgetMemoryResult,
  QuietMemoryOptions,
  QuietMemoryResult,
  RestoreMemoryOptions,
  RestoreMemoryResult,
  forgetMemory,
  quietMemory,
  restoreMemory,
} from './boundaries.js';
import type { RiverMode, RiverModeConfig } from './bridge.js';
import type { DeletionIndex } from './deletions.js';
import type {
  RecallMode,
  RecallRetrievalBudget,
  RecallTributariesResult,
  RerankRecallOptions,
  RiverEmbeddingFunction,
  SemanticRecallOptions,
} from './recall.js';
import type {
  DecayPolicy,
  ImmuneLimits,
  RiverStore,
  Tributary,
  TributaryInput,
} from './store.js';

export * from './bridge.js';
export {
  BOUNDARY_ERROR_CODES,
  forgetMemory,
  quietMemory,
  restoreMemory,
} from './boundaries.js';
export type {
  BoundaryErrorCode,
  ForgetMemoryOptions,
  ForgetMemoryResult,
  QuietMemoryOptions,
  QuietMemoryResult,
  RestoreMemoryOptions,
  RestoreMemoryResult,
} from './boundaries.js';
export type {
  ApplyTurnDecisionSupersedeInput,
  ApplyTurnDecisionsOptions,
  ApplyTurnDecisionsResult,
  DecayPolicy,
  FlowState,
  ImmuneLimits,
  RiverStore,
  StateHistoryEvent,
  Tributary,
  TributaryInput,
} from './store.js';
export type {
  RecallMode,
  RecallTributariesResult,
  RecalledTributaryItem,
  RerankRecallOptions,
  RiverEmbeddingFunction,
  SemanticRecallOptions,
} from './recall.js';

export interface MemoryRiverOptions {
  root?: string;
  store?: RiverStore;
  conversation?: string;
  modeConfig?: RiverModeConfig;
  immuneLimits?: ImmuneLimits;
}

export interface MemoryRiverWriteOptions {
  nowMs?: number;
  conversation?: string;
  deletionIndex?: DeletionIndex;
  deletionRoot?: string;
}

export interface MemoryRiverWriteRejectedItem {
  id: string | null;
  factKey: string | null;
  errorCode: BoundaryErrorCode;
}

export type MemoryRiverWriteSingleResult =
  | {
      ok: true;
      action: 'write';
      tributary: Tributary;
    }
  | {
      ok: false;
      action: 'write';
      id?: string | null;
      factKey?: string | null;
      errorCode: BoundaryErrorCode;
      error: string;
    };

export type MemoryRiverWriteBatchResult =
  | {
      ok: boolean;
      action: 'write';
      written: Tributary[];
      rejected: MemoryRiverWriteRejectedItem[];
    }
  | {
      ok: false;
      action: 'write';
      errorCode: BoundaryErrorCode;
      error: string;
    };

export interface MemoryRiverRecallColdArchiveOptions {
  mode?: RiverMode;
  preCos?: number;
  topK?: number;
  rerankThreshold?: number;
  maxItems?: number;
  embedTimeoutMs?: number;
  rerankTimeoutMs?: number;
  embedFn?: RiverEmbeddingFunction;
  fetchFn?: typeof fetch;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  env?: Record<string, string | undefined>;
}

export interface MemoryRiverRecallOptions {
  query?: string;
  conversation?: string;
  nowMs?: number;
  deletionRoot?: string;
  deletionIndex?: DeletionIndex | null;
  matchedTags?: string[];
  allowDampedQuote?: boolean;
  limit?: number;
  halfLifeHours?: number;
  decayFloor?: number;
  minTriggerScore?: number;
  minTaglessTextScore?: number;
  maxQueryChars?: number;
  retrievalBudget?: RecallRetrievalBudget | null;
  /** Uses modeConfig.parsed.semantic when omitted, then falls back to off. */
  semanticMode?: RecallMode;
  semanticOptions?: SemanticRecallOptions;
  rerankMode?: RecallMode;
  rerankOptions?: RerankRecallOptions;
  signal?: AbortSignal | null;
  deadlineMs?: number;
  prefetchedTributaries?: Tributary[] | null;
  coldArchive?: MemoryRiverRecallColdArchiveOptions;
  coldMode?: RiverMode;
  includeCold?: boolean;
}

export interface MemoryRiverRecallResult {
  items: RecallTributariesResult['items'];
  coldItems: Array<Record<string, unknown>>;
  prompt: string;
  diagnostics: {
    hot?: RecallTributariesResult;
    cold?: Record<string, unknown> | null;
    degraded: boolean;
    skippedReason?: string;
    deletionError?: string;
  };
}

export type MemoryRiverUpdateTarget =
  | string
  | {
      id: string;
      conversation?: string;
    };

export interface MemoryRiverUpdatePatch {
  action?: 'quiet' | 'damp' | 'restore' | 'reopen' | 'merge' | 'update' | string;
  conversation?: string;
  nowMs?: number;
  reason?: string;
  evidence?: string;
  targetId?: string;
  operator?: string;
  summary?: string;
  quote?: string;
  tags?: string[];
  importance?: number;
  emotion_peak?: number;
  decay_policy?: DecayPolicy;
  fact_key?: string | null;
  factKey?: string | null;
  valid_to?: number | string | null;
  state_reason?: string;
  occurred_at?: number | string;
  occurred_date?: string;
}

export interface MemoryRiverUpdateOptions {
  action?: MemoryRiverUpdatePatch['action'];
  conversation?: string;
  nowMs?: number;
  reason?: string;
  evidence?: string;
  targetId?: string;
  operator?: string;
}

export type MemoryRiverUpdateResult =
  | QuietMemoryResult
  | RestoreMemoryResult
  | {
      ok: true;
      action: 'merge' | 'update';
      id: string;
      tributary: Tributary;
    }
  | {
      ok: false;
      action: string;
      id?: string;
      errorCode: BoundaryErrorCode;
      error: string;
    };

export type MemoryRiverDeleteTarget =
  | string
  | Omit<ForgetMemoryOptions, 'root' | 'store'>;

export interface MemoryRiver {
  readonly root: string;
  readonly store: RiverStore;
  write(input: TributaryInput, options?: MemoryRiverWriteOptions): Promise<MemoryRiverWriteSingleResult>;
  write(input: TributaryInput[], options?: MemoryRiverWriteOptions): Promise<MemoryRiverWriteBatchResult>;
  recall(query?: string, options?: Omit<MemoryRiverRecallOptions, 'query'>): Promise<MemoryRiverRecallResult>;
  recall(options?: MemoryRiverRecallOptions): Promise<MemoryRiverRecallResult>;
  update(
    target: MemoryRiverUpdateTarget,
    patch?: MemoryRiverUpdatePatch,
    options?: MemoryRiverUpdateOptions,
  ): Promise<MemoryRiverUpdateResult>;
  delete(
    target: MemoryRiverDeleteTarget,
    options?: Omit<ForgetMemoryOptions, 'root' | 'store'>,
  ): Promise<ForgetMemoryResult>;
  forget(options?: Omit<ForgetMemoryOptions, 'root' | 'store'>): Promise<ForgetMemoryResult>;
  quiet(options?: Omit<QuietMemoryOptions, 'root' | 'store'>): Promise<QuietMemoryResult>;
  restore(options?: Omit<RestoreMemoryOptions, 'root' | 'store'>): Promise<RestoreMemoryResult>;
}

export declare function createMemoryRiver(options?: MemoryRiverOptions): MemoryRiver;

declare const _default: {
  createMemoryRiver: typeof createMemoryRiver;
  BOUNDARY_ERROR_CODES: typeof BOUNDARY_ERROR_CODES;
  forgetMemory: typeof forgetMemory;
  quietMemory: typeof quietMemory;
  restoreMemory: typeof restoreMemory;
};

export default _default;
