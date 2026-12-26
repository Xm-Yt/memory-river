import type { JudgeCandidate } from './judge.js';

export declare const DEFAULT_LLM_BASE_URL: string;
export declare const DEFAULT_LLM_MODEL: string;
export declare const JUDGE_SYSTEM_PROMPT: string;

export interface ResolveRiverLlmConfigOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  env?: Record<string, string | undefined>;
}

export interface ResolvedRiverLlmConfig {
  model: string;
  key: string;
  baseUrl: string;
}

export interface LlmRiverJudgeCallMeta {
  ok: boolean;
  endpoint: string;
  model: string;
  elapsedMs: number;
  usage: Record<string, unknown> | null;
  finishReason: string;
  rawContent: string;
}

export interface CreateLlmRiverJudgeOptions {
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  env?: Record<string, string | undefined>;
  maxJsonRetries?: number;
  fetchImpl?: typeof fetch;
  onCallMeta?: ((meta: LlmRiverJudgeCallMeta) => void) | null;
}

export interface LlmRiverJudgeInput {
  userText?: string;
  assistantText?: string;
  eligibleItems?: JudgeCandidate[];
  recalledItems?: JudgeCandidate[];
  prompt?: string;
}

export type LlmRiverJudgeFunction = (input?: LlmRiverJudgeInput) => Promise<string>;

export declare function resolveRiverLlmConfig(
  options?: ResolveRiverLlmConfigOptions,
): ResolvedRiverLlmConfig;

export declare function createLlmRiverJudge(
  options?: CreateLlmRiverJudgeOptions,
): LlmRiverJudgeFunction;
