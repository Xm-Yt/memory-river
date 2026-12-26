import type { RecallRetrievalBudget, RiverEmbeddingFunction } from './recall.js';
import type { Tributary } from './store.js';

export declare const DEFAULT_SEMANTIC_MODEL: string;
export declare const DEFAULT_SEMANTIC_DIMS: number;
export declare const DEFAULT_SEMANTIC_TIMEOUT_MS: number;
export declare const DEFAULT_T_COS: number;
export declare const DEFAULT_T_COS_MID: number;
export declare const DEFAULT_MARGIN_MIN: number;
export declare const DEFAULT_T_FINAL: number;
export declare const SEMANTIC_WEIGHT: number;
export declare const MIN_SEMANTIC_QUERY_ALNUM_CJK: number;
export declare const VECTOR_CACHE_FILENAME: string;
export declare const LEGACY_CACHE_FILENAME: string;
export declare const MAX_VECTOR_CACHE_SNAPSHOTS: number;

export interface VectorCacheEntry {
  text_sha256: string;
  vector: number[];
  updated_at?: number | string;
}

export interface VectorCacheSnapshot {
  model: string;
  dims: number;
  items: Record<string, VectorCacheEntry>;
  cachePath: string;
}

export interface RefreshRiverVectorCacheOptions {
  root?: string;
  cachePath?: string;
  model?: string;
  embedFn?: RiverEmbeddingFunction;
}

export interface RefreshRiverVectorCacheResult {
  ok: true;
  cachePath: string;
  model: string;
  dims: number;
  total: number;
  embeddedCount: number;
  reusedCount: number;
}

export interface EmbedQueryWithTimeoutOptions {
  timeoutMs?: number;
  embedFn?: RiverEmbeddingFunction;
}

export interface EmbedQueryWithTimeoutResult {
  ok: boolean;
  vector: number[] | null;
  elapsedMs: number;
  timedOut?: boolean;
  error: string | null;
}

export interface SemanticScoreEntry {
  id: string;
  cosine: number;
  rawCosine: number;
  semanticTrigger: number;
  passedThreshold: boolean;
  passReason: 'high_cosine' | 'mid_margin' | null;
}

export interface ScoreTributariesSemanticallyOptions {
  query?: string;
  activeTributaries?: Tributary[];
  root?: string;
  cachePath?: string;
  cache?: VectorCacheSnapshot | null;
  model?: string;
  tCos?: number;
  tCosMid?: number;
  marginMin?: number;
  timeoutMs?: number;
  embedFn?: RiverEmbeddingFunction;
  cosineFn?: (a: number[], b: number[]) => number;
  retrievalBudget?: RecallRetrievalBudget | null;
}

export interface ScoreTributariesSemanticallyResult {
  ok: boolean;
  calledEmbedding?: boolean;
  degraded: boolean;
  timedOut?: boolean;
  skippedReason?: string | null;
  error?: string | null;
  elapsedMs?: number;
  embedElapsedMs?: number;
  model?: string;
  dims?: number;
  tCos?: number;
  tCosMid?: number;
  marginMin?: number;
  top1Margin?: number | null;
  scoresById?: Map<string, SemanticScoreEntry>;
  rankedCandidates?: Array<Omit<SemanticScoreEntry, 'semanticTrigger'>>;
  topCandidates?: Array<Pick<SemanticScoreEntry, 'id' | 'cosine' | 'passedThreshold' | 'passReason'>>;
}

export declare function buildTributaryEmbeddingText(
  tributary?: Partial<Pick<Tributary, 'summary' | 'text' | 'tags'>>,
): string;

export declare function sha256Hex(text: unknown): string;

export declare function countSemanticQueryUnits(query?: string): number;

export declare function isQueryEligibleForSemantic(query?: string): boolean;

export declare function computeCosine(a: number[], b: number[]): number;

export declare function resolveVectorCachePath(options?: {
  root?: string;
  cachePath?: string;
}): string;

export declare function readVectorCache(options?: {
  root?: string;
  cachePath?: string;
}): Promise<VectorCacheSnapshot | null>;

export declare function getValidCachedVector(
  cache: VectorCacheSnapshot | null | undefined,
  tributary: Partial<Tributary> | null | undefined,
  options?: { expectedModel?: string },
): number[] | null;

export declare function refreshRiverVectorCache(
  options?: RefreshRiverVectorCacheOptions,
): Promise<RefreshRiverVectorCacheResult>;

export declare function warmupSemanticModel(
  embedFn?: RiverEmbeddingFunction,
): Promise<boolean>;

export declare function embedQueryWithTimeout(
  query: string,
  options?: EmbedQueryWithTimeoutOptions,
): Promise<EmbedQueryWithTimeoutResult>;

export declare function scoreTributariesSemantically(
  options?: ScoreTributariesSemanticallyOptions,
): Promise<ScoreTributariesSemanticallyResult>;

export declare function defaultCosine(a: ArrayLike<number>, b: ArrayLike<number>): number;
