import type { DeletionIndex } from './deletions.js';
import type { DecayPolicy, FlowState, Tributary } from './store.js';

export declare const ASKS_QUOTE: RegExp;
export declare const META_DISCUSSION_CUE: RegExp;
export declare const LITERAL_WORD_REF_CUE: RegExp;
export declare const GENUINE_EPISODIC_CUE: RegExp;

export declare const DEFAULT_HALF_LIFE_HOURS: number;
export declare const DECAY_POLICY_FLOORS: Readonly<Record<DecayPolicy, number>>;
export declare const DEFAULT_DECAY_FLOOR: number;
export declare const DEFAULT_MIN_TRIGGER: number;
export declare const DEFAULT_MIN_TAGLESS_TEXT_SCORE: number;
export declare const CAUSALITY_TOLERANCE_MS: number;
export declare const STOP_BIGRAMS: Set<string>;

export type RecallMode = 'off' | 'shadow' | 'active';

export interface TimeDecayAnchor {
  ok: boolean;
  text: string;
  reason?: string;
  occurredText: string;
  lastRecalledText: string | null;
}

export interface TimeDecayResult {
  decay: number;
  decayFloor: number;
  decayPolicy: string;
  ageHours: number;
  anchorAt: number | string | null;
  fellBackToOccurredAt: boolean;
  relativeTime: string;
  occurredRelativeTime: string;
  timeAnchor: TimeDecayAnchor;
}

export interface TriggerEvaluation {
  hitTags: string[];
  tagScore: number;
  textScore: number;
  cjkBigramHits: number;
  asciiWordHits: number;
  triggerScore: number;
}

export interface RecalledTributaryItem {
  id: string;
  tributary: Tributary;
  hitTags: string[];
  tagScore: number;
  textScore: number;
  triggerScore: number;
  semanticCosine?: number | null;
  rerankScore?: number | null;
  semanticTrigger?: number;
  matchedBy?: 'rule' | 'semantic' | 'both' | 'rerank';
  intensity: number;
  decay: number;
  ageHours: number;
  score: number;
  anchorAt: number | string | null;
  fellBackToOccurredAt: boolean;
  relativeTime: string;
  occurredRelativeTime: string;
  timeAnchor: TimeDecayAnchor;
  readOnlyQuote: boolean;
  eligibleForEffectiveRecall: boolean;
}

export interface RenderedRecallRow {
  item: RecalledTributaryItem;
  line: string;
}

export interface RecallBlockedItem {
  id: string;
  flow_state: FlowState | string;
  reason: string;
  valid_to?: number | string | null;
  superseded_by?: string | null;
}

export interface SemanticRecallMetadata {
  mode: RecallMode;
  calledEmbedding: boolean;
  degraded: boolean;
  timedOut?: boolean;
  skippedReason: string | null;
  error?: string | null;
  elapsedMs: number;
  embedElapsedMs?: number | null;
  model?: string | null;
  dims?: number | null;
  tCos?: number;
  tCosMid?: number;
  marginMin?: number;
  top1Margin?: number | null;
  tFinal?: number;
  ruleIds?: string[];
  fusedIds?: string[];
  semanticAddedIds?: string[];
  topCandidates: Array<Record<string, unknown>>;
  shadowItems: Array<Record<string, unknown>>;
}

export interface RerankRecallMetadata {
  mode: RecallMode;
  calledRerank: boolean;
  degraded?: boolean;
  timedOut?: boolean;
  skippedReason: string | null;
  reason?: string | null;
  elapsedMs?: number;
  model?: string | null;
  preCos?: number;
  threshold?: number;
  topK?: number;
  top1Cosine?: number;
  candidates?: Array<Record<string, unknown>>;
  rerankPassedIds?: string[];
}

export interface RecallRetrievalBudget {
  limitMs: number;
  remaining(): number;
  hasTime(): boolean;
  cap(ms: number): number;
  run<T>(fn: () => Promise<T>, fallback: T): Promise<T>;
}

export type RiverEmbeddingFunction = (
  text: string,
  options: { signal: AbortSignal },
) => number[] | null | Promise<number[] | null>;

export interface SemanticRecallOptions {
  cachePath?: string;
  cache?: unknown;
  model?: string;
  tCos?: number;
  tCosMid?: number;
  marginMin?: number;
  tFinal?: number;
  timeoutMs?: number;
  embedFn?: RiverEmbeddingFunction;
  cosineFn?: (a: number[], b: number[]) => number;
}

export interface RerankRecallOptions {
  preCos?: number;
  minCandidateCos?: number;
  topK?: number;
  threshold?: number;
  timeoutMs?: number;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}

export interface RecallTributariesOptions {
  conversation?: string;
  matchedTags?: string[];
  query?: string;
  nowMs?: number;
  allowDampedQuote?: boolean;
  halfLifeHours?: number;
  decayFloor?: number;
  minTriggerScore?: number;
  minTaglessTextScore?: number;
  maxQueryChars?: number;
  limit?: number;
  root?: string;
  retrievalBudget?: RecallRetrievalBudget | null;
  /** Defaults to off for direct recallTributaries calls. */
  semanticMode?: RecallMode;
  semanticOptions?: SemanticRecallOptions;
  rerankMode?: RecallMode;
  rerankOptions?: RerankRecallOptions;
  signal?: AbortSignal | null;
  deadlineMs?: number;
  prefetchedTributaries?: Tributary[] | null;
  deletionIndex?: DeletionIndex | null;
  deletionRoot?: string;
}

export interface RecallTributariesResult {
  items: RecalledTributaryItem[];
  prompt: string;
  blocked: RecallBlockedItem[];
  metaFiltered?: boolean;
  degraded?: boolean;
  cancelled?: boolean;
  skippedReason?: string;
  deletionError?: string;
  stateError?: string;
  semantic?: SemanticRecallMetadata;
  rerank?: RerankRecallMetadata;
}

export declare function isTributaryExpired(
  tributary: Partial<Tributary> | null | undefined,
  nowMs?: number,
): boolean;

export declare function getSemanticHighBandIds(
  semanticMeta: SemanticRecallMetadata | null | undefined,
): string[];

export declare function parseValidOccurredMs(raw: unknown): number;

export declare function isFutureTimestamp(
  occurredMs: number,
  nowMs?: number,
  toleranceMs?: number,
): boolean;

export declare function resolveDecayFloor(
  tributary: Partial<Tributary> | null | undefined,
  explicitDecayFloor?: number,
): number;

export declare function isMetaOrLiteralQuery(query?: string): boolean;

export declare function computeIntensity(emotionPeak?: number, importance?: number): number;

export declare function computeTimeDecay(
  tributary: Partial<Tributary> | null | undefined,
  options?: {
    nowMs?: number;
    halfLifeHours?: number;
    decayFloor?: number;
  },
): TimeDecayResult;

export declare function evaluateTrigger(
  tributary: Partial<Tributary> | null | undefined,
  options?: {
    matchedTags?: string[];
    query?: string;
  },
): TriggerEvaluation;

export declare function renderRiverRecallRows(
  items?: RecalledTributaryItem[],
  options?: {
    max?: number;
    maxChars?: number;
  },
): RenderedRecallRow[];

export declare function renderRiverRecall(
  items?: RecalledTributaryItem[],
  options?: {
    max?: number;
    maxChars?: number;
  },
): string;

export declare function recallTributaries(
  options?: RecallTributariesOptions,
): Promise<RecallTributariesResult>;
