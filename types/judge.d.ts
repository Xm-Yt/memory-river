import type { DeletionIndex } from './deletions.js';
import type { Tributary } from './store.js';

export interface JudgeCandidate extends Partial<Pick<Tributary,
  'id' | 'tags' | 'summary' | 'text' | 'quote' | 'flow_state' | 'recall_count' | 'importance' | 'emotion_peak'
>> {
  tributary?: Partial<Tributary>;
  eligibleForEffectiveRecall?: boolean;
}

export interface JudgeTurnText {
  userText?: string;
  assistantText?: string;
}

export interface JudgeRecallDecision {
  id: string;
  assistant_quote: string;
  confidence: unknown;
  isLegacyString?: boolean;
}

export interface JudgeSupersedeDecision {
  id: string;
  reason: string;
  user_quote: string;
  assistant_quote: string;
  confidence: unknown;
}

export interface JudgeDampDecision extends JudgeSupersedeDecision {
  bilateral_consensus: boolean;
}

export interface JudgeDecision {
  recalled: JudgeRecallDecision[];
  damped: JudgeDampDecision[];
  superseded: JudgeSupersedeDecision[];
  notes: string;
}

export interface JudgeRejection {
  action: 'recall' | 'damp' | 'supersede';
  id: string;
  reason: string;
  raw: JudgeRecallDecision | JudgeDampDecision | JudgeSupersedeDecision;
}

export interface JudgeVerificationOptions extends JudgeTurnText {
  eligibleIds?: ReadonlySet<string>;
  eligibleItems?: JudgeCandidate[];
  includeDampSuggestions?: boolean;
  includeSupersedeSuggestions?: boolean;
  shadowSupersede?: boolean;
}

export interface JudgeVerificationResult {
  verifiedDamped: JudgeDampDecision[];
  verifiedRecalled: JudgeRecallDecision[];
  verifiedSuperseded: JudgeSupersedeDecision[];
  shadowSuperseded: JudgeSupersedeDecision[];
  rejected: JudgeRejection[];
}

export interface JudgePayload {
  conversation: string | undefined;
  userText: string;
  assistantText: string;
  recalledItems: JudgeCandidate[];
  eligibleItems: JudgeCandidate[];
  prompt: string;
}

export type JudgeCallback = (payload: JudgePayload) => unknown;
export type LegacyJudgeCallback =
  (userText: string, assistantText: string, recalledItems: JudgeCandidate[], payload: JudgePayload) => unknown;

export interface JudgeRiverTurnOptions extends JudgeTurnText {
  conversation?: string;
  recalledItems?: JudgeCandidate[];
  nowMs?: number;
  root?: string;
  env?: Record<string, string | undefined>;
  llmJudge?: JudgeCallback;
  dryRun?: boolean;
  allowAutoDamp?: boolean;
  /** Defaults to false. Dry runs still report verified suggestions in wouldSupersede. */
  allowAutoSupersede?: boolean;
  /** When true (and allowAutoSupersede is false), verified suggestions are reported in wouldSupersede without mutating state. */
  shadowSupersede?: boolean;
  turnKey?: string;
  deletionIndex?: DeletionIndex | null;
  deletionRoot?: string;
}

export interface JudgeTributarySnapshot extends Partial<Tributary> {
  id: string;
}

export interface JudgeRiverTurnResult {
  ok: boolean;
  dryRun: boolean;
  degraded: boolean;
  error?: string;
  idempotentSkipped?: boolean;
  damped: Tributary[];
  recalled: Tributary[];
  superseded: Tributary[];
  wouldDamp: JudgeTributarySnapshot[];
  wouldRecall: JudgeTributarySnapshot[];
  wouldSupersede: Array<JudgeTributarySnapshot & {
    valid_to: number;
    superseded_by: string;
    supersede_reason: string;
    updated_at: number;
  }>;
  rejected: JudgeRejection[];
  promoteCandidates: Array<JudgeTributarySnapshot & { promote_reason: string }>;
  notes: string;
}

export declare function checkPromoteCandidate(tributary: Partial<Tributary> | null | undefined): {
  eligible: boolean;
  reason: string;
};
export declare function splitClauses(text?: string): Array<{ body: string; punct: string }>;
export declare function isQuestionOrNegationClause(clauseBody?: string, trailingPunct?: string): boolean;
export declare function buildJudgePrompt(options?: JudgeTurnText & { eligibleItems?: JudgeCandidate[] }): string;
export declare function parseJudgeOutput(raw: unknown): JudgeDecision;
export declare function defaultFallbackJudge(options?: JudgeTurnText & { recalledItems?: JudgeCandidate[] }): Promise<JudgeDecision>;
export declare function verifyDecisionsLocally(
  decision: Partial<Pick<JudgeDecision, 'damped' | 'recalled' | 'superseded'>>,
  options?: JudgeVerificationOptions,
): JudgeVerificationResult;
export declare function judgeRiverTurn(options?: JudgeRiverTurnOptions): Promise<JudgeRiverTurnResult>;
export declare function judgeRiverTurn(
  options: Omit<JudgeRiverTurnOptions, 'llmJudge'> & { llmJudge: LegacyJudgeCallback },
): Promise<JudgeRiverTurnResult>;
