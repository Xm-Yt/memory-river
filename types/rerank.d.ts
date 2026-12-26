import type { Tributary } from './store.js';

export declare const DEFAULT_RERANK_BASE_URL: string;
export declare const DEFAULT_RERANK_MODEL: string;
export declare const DEFAULT_RERANK_TIMEOUT_MS: number;
export declare const DEFAULT_RERANK_PRE_COS: number;
export declare const DEFAULT_RERANK_MIN_CANDIDATE_COS: number;
export declare const DEFAULT_RERANK_TOP_K: number;
export declare const DEFAULT_RERANK_THRESHOLD: number;

export interface RerankCandidateInput {
  trib: Pick<Tributary, 'id'> & Partial<Pick<Tributary, 'summary' | 'text' | 'tags'>>;
  cosine?: number;
  rankBefore?: number;
}

export interface RerankResultEntry {
  id: string;
  cosine: number;
  relevanceScore: number;
  rawRelevanceScore: number;
  rankBefore: number;
  rankAfter: number;
  rankDelta: number;
}

export interface RerankTributariesOptions {
  query?: string;
  candidates?: RerankCandidateInput[];
  timeoutMs?: number;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}

export interface RerankTributariesResult {
  ok: boolean;
  calledRerank: boolean;
  degraded: boolean;
  timedOut: boolean;
  reason: string | null;
  elapsedMs: number;
  model: string;
  results: RerankResultEntry[];
  scoresById: Map<string, RerankResultEntry>;
}

export declare function resolveRerankApiKey(env?: Record<string, string | undefined>): string;
export declare function resolveRerankBaseUrl(env?: Record<string, string | undefined>): string;
export declare function resolveRerankModel(env?: Record<string, string | undefined>): string;

export declare function rerankTributaries(
  options?: RerankTributariesOptions,
): Promise<RerankTributariesResult>;
