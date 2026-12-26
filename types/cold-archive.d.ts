import type { DeletionIndex } from './deletions.js';
import type { RecallMode, RecallRetrievalBudget, RiverEmbeddingFunction } from './recall.js';

export declare const COLD_ARCHIVE_FILENAME: string;
export declare const COLD_VECTORS_FILENAME: string;
export declare const DEFAULT_COLD_PRE_COS: number;
export declare const DEFAULT_COLD_TOP_K: number;
export declare const DEFAULT_COLD_RERANK_THRESHOLD: number;
export declare const DEFAULT_COLD_MAX_ITEMS: number;
export declare const MAX_COLD_ARCHIVE_CACHE_ENTRIES: number;

export interface ColdArchiveRecord {
  id: string;
  text: string;
  day?: string;
  source?: string;
  tags?: string[];
  conversation?: string;
  source_conversation?: string;
  sourceConversation?: string;
  conversations?: string[];
  message_id?: string;
  source_id?: string;
  source_key?: string;
  fingerprint?: string | null;
  version?: string | number;
  occurred_date?: string;
  [key: string]: unknown;
}

export interface ColdArchiveMatchedItem {
  id: string;
  record: ColdArchiveRecord;
  conversation: string;
  cosine: number;
  relevanceScore: number;
}

export interface ColdArchiveRenderedRow {
  item: ColdArchiveMatchedItem | ColdArchiveRecord;
  line: string;
}

export interface ColdArchiveShadowItem {
  id: string;
  day?: string;
  relevanceScore: number;
  cosine: number;
  preview: string;
}

export interface ColdArchiveCandidate {
  id: string;
  day?: string;
  source?: string;
  conversation?: string;
  cosine: number;
  relevanceScore?: number;
  rankBefore: number;
  rankAfter?: number;
  rankDelta?: number;
  passedThreshold?: boolean;
  preview?: string;
}

export interface RecallColdArchiveOptions {
  query?: string;
  conversation?: string;
  root?: string;
  mode?: RecallMode;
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
  retrievalBudget?: RecallRetrievalBudget | null;
  deletionIndex?: DeletionIndex | null;
  deletionRoot?: string;
}

export interface RecallColdArchiveResult {
  ok: boolean;
  mode: RecallMode;
  calledEmbedding: boolean;
  calledRerank: boolean;
  degraded: boolean;
  timedOut: boolean;
  skippedReason?: string | null;
  reason?: string | null;
  elapsedMs: number;
  embedElapsedMs?: number;
  rerankElapsedMs?: number;
  model?: string | null;
  preCos?: number;
  rerankThreshold?: number;
  topK?: number;
  top1Cosine?: number;
  items: ColdArchiveMatchedItem[];
  prompt: string;
  shadowItems?: ColdArchiveShadowItem[];
  candidates?: ColdArchiveCandidate[];
  rerankPassedIds?: string[];
}

export declare function resolveColdArchiveConversation(
  record: Partial<ColdArchiveRecord> | null | undefined,
): string;

export declare function renderColdArchiveRecallRows(
  items?: Array<ColdArchiveMatchedItem | ColdArchiveRecord>,
  options?: { maxChars?: number },
): ColdArchiveRenderedRow[];

export declare function renderColdArchiveRecall(
  items?: Array<ColdArchiveMatchedItem | ColdArchiveRecord>,
  options?: { maxChars?: number },
): string;

export declare function recallColdArchive(
  options?: RecallColdArchiveOptions,
): Promise<RecallColdArchiveResult | null>;
