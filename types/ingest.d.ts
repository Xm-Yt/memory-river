import type { RiverMode } from './bridge.js';
import type { DeletionIndex } from './deletions.js';

export interface RiverExtractedTributary {
  summary: string;
  quote: string;
  tags: string[];
  importance: number;
  emotion_peak: number;
  fact_key?: string;
  supersedes?: string[];
  follows_event_id?: string | null;
}

export interface RiverExtractorInput {
  date: string;
  transcript: string;
  existingBrief?: string;
}

export interface RiverIngestExtractorInput extends RiverExtractorInput {
  conversation: string;
  existingBrief: string;
}

export type RiverIngestExtractor =
  (input: RiverIngestExtractorInput) => RiverExtractedTributary[] | Promise<RiverExtractedTributary[]>;

export interface LlmRiverExtractorOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export declare function createLlmRiverExtractor(
  options?: LlmRiverExtractorOptions,
): (input: RiverExtractorInput) => Promise<RiverExtractedTributary[]>;

export interface RiverIngestMessage {
  id?: string;
  text?: string;
  at?: number | string;
  self?: boolean;
  direction?: string;
  role?: string;
  [key: string]: unknown;
}

export interface IngestRiverDayOptions {
  conversation: string;
  date: string;
  items?: Array<RiverIngestMessage | { row: RiverIngestMessage }>;
  root?: string;
  dataDir?: string;
  extractor?: RiverIngestExtractor | null;
  minMessages?: number;
  minNewMessages?: number;
  maxPerDay?: number;
  refreshVectors?: boolean;
  nowMs?: number;
  force?: boolean;
  turnKey?: string;
  deletionIndex?: DeletionIndex | null;
  deletionRoot?: string;
  /** Explicit mode overrides the mode file and environment. Default resolution is shadow. */
  supersedeMode?: RiverMode;
  env?: Record<string, string | undefined>;
  modeFile?: string;
}

export interface RiverIngestRejection {
  reason: string;
  id?: string;
  summary?: string;
  quote?: string;
}

export type RiverIngestVectorRefresh =
  | { ok: true; cachePath: string; model: string; dims: number; total: number; embeddedCount: number; reusedCount: number }
  | { ok: false; error: string };

export type IngestRiverDayResult = {
  ok: true;
  count: number;
  added: number;
  ids: string[];
} & (
  | { skipped: 'too_few_messages' | 'up_to_date'; added: 0; ids: [] }
  | {
      skipped?: never;
      date: string;
      conversation: string;
      supersededIds: string[];
      supersedeBlockedIds: string[];
      shadowSupersededIds: string[];
      supersedeMode: RiverMode;
      supersedeAuditError?: string;
      rejected: RiverIngestRejection[];
      vectorRefresh: RiverIngestVectorRefresh | null;
    }
);

export declare function verifyFollowUpProgress(
  parent: Record<string, unknown>,
  row: Record<string, unknown>,
  nowMs: number,
  message: Record<string, unknown>,
  peers?: Array<Record<string, unknown>>,
): boolean;

export declare function ingestRiverDay(options: IngestRiverDayOptions): Promise<IngestRiverDayResult>;
