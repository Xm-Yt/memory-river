export declare const FLOW_STATES: readonly ['active', 'damped', 'merged'];
export type FlowState = (typeof FLOW_STATES)[number];
export type DecayPolicy = 'immune' | 'slow' | 'standard';

export declare const DEFAULT_RIVER_ROOT: string;
export declare const DEFAULT_LOCK_STALE_MS: number;
export declare const DEFAULT_LOCK_TIMEOUT_MS: number;

export interface ImmuneLimits {
  perConversation: number;
  global: number;
}

export interface StateHistoryEvent {
  from: FlowState | 'seed' | 'ingest';
  to: FlowState;
  reason: string;
  operator: string;
  evidence?: string;
  at: number | string;
}

export interface Tributary {
  id: string;
  conversation: string;
  tags: string[];
  summary?: string;
  text?: string;
  quote?: string;
  fact_key?: string;
  fingerprint?: string | null;
  fact_fingerprint?: string | null;
  ingest_date?: string;
  ingest_turn_key?: string;
  source_message_id?: string;
  source_message_ids?: string[];
  source_message_key?: string;
  source_quote_start?: number;
  source_quote_end?: number;
  occurred_at: number | string;
  occurred_date?: string;
  last_recalled_at: number | string | null;
  emotion_peak: number;
  importance: number;
  recall_count: number;
  decay_policy?: DecayPolicy;
  decay_policy_set_by?: string;
  decay_policy_set_at?: number;
  valid_to?: number | string | null;
  superseded_by?: string | null;
  /** Current ingest and write-sync persist arrays. Legacy rows may contain a single ID. */
  supersedes?: string[] | string;
  supersede_reason?: string;
  follows_event_id?: string | null;
  reopens?: string;
  valid_from?: number;
  fact_text?: string;
  op_id?: string;
  write_turn_keys?: string[];
  merged_into?: string;
  flow_state: FlowState;
  state_reason: string;
  state_history: StateHistoryEvent[];
  updated_at: number | string;
  last_turn_key?: string;
  applied_turn_keys?: string[];
  [key: string]: unknown;
}

export interface TributaryInput {
  id: string;
  conversation?: string;
  tags?: string[];
  summary?: string;
  text?: string;
  quote?: string;
  fact_key?: string;
  factKey?: string;
  fingerprint?: string | null;
  fact_fingerprint?: string | null;
  ingest_date?: string;
  ingest_turn_key?: string;
  source_message_id?: string;
  source_message_ids?: string[];
  source_message_key?: string;
  source_quote_start?: number;
  source_quote_end?: number;
  occurred_at?: number | string;
  occurred_date?: string;
  last_recalled_at?: number | string | null;
  emotion_peak?: number;
  importance?: number;
  recall_count?: number;
  decay_policy?: DecayPolicy;
  valid_to?: number | string | null;
  superseded_by?: string | null;
  /** Use an array for new records. The store also accepts legacy snapshots. */
  supersedes?: string[] | string;
  supersede_reason?: string;
  follows_event_id?: string | null;
  reopens?: string;
  valid_from?: number;
  fact_text?: string;
  op_id?: string;
  write_turn_keys?: string[];
  flow_state?: FlowState;
  state_reason?: string;
  state_history?: StateHistoryEvent[];
  updated_at?: number | string;
  [key: string]: unknown;
}

export interface FileLockOptions {
  staleMs?: number;
  timeoutMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  createParent?: boolean;
}

export interface WriteTributariesPlanResult<TResult = unknown> {
  entries?: TributaryInput[];
  result?: TResult;
}

export interface WriteTributariesOptions {
  nowMs?: number;
  initialize?: boolean;
}

export interface WriteTributariesResult<TResult = unknown> {
  rows: Tributary[];
  result?: TResult;
  alreadyExists?: boolean;
}

export interface MarkEffectiveRecallResult {
  ok: boolean;
  blocked: boolean;
  stale?: boolean;
  flow_state?: FlowState;
  reason?: string;
  tributary: Tributary | null;
}

export interface DampTributaryMeta {
  operator?: string;
  evidence?: string;
}

export interface MarkMergedMeta {
  targetId: string;
  operator?: string;
  evidence?: string;
}

export interface ReopenTributaryOptions {
  reason: string;
  operator?: string;
  evidence: string;
  updatedAt?: number;
}

export interface ApplyTurnDecisionDampInput {
  id: string;
  reason?: string;
  operator?: string;
  evidence?: string;
  user_quote?: string;
}

export interface ApplyTurnDecisionRecallInput {
  id: string;
}

export interface ApplyTurnDecisionSupersedeInput {
  id: string;
  reason?: string;
  operator?: string;
  evidence?: string;
  user_quote?: string;
  replacementId?: string;
}

export interface ApplyTurnDecisionsOptions {
  damped?: Array<string | ApplyTurnDecisionDampInput>;
  recalled?: Array<string | ApplyTurnDecisionRecallInput>;
  superseded?: Array<string | ApplyTurnDecisionSupersedeInput>;
  nowMs?: number;
  turnKey?: string;
  conversation?: string;
}

export interface ApplyTurnDecisionsResult {
  ok: true;
  idempotentSkipped: boolean;
  damped: Tributary[];
  recalled: Tributary[];
  superseded: Tributary[];
}

export interface RiverStore {
  readonly root: string;
  statePath(): string;
  getTributary(id: string): Promise<Tributary | null>;
  listAllTributaries(): Promise<Tributary[]>;
  upsertTributary(entry: TributaryInput): Promise<Tributary>;
  writeTributaries<TResult = unknown>(
    plan: (existing: Tributary[]) => WriteTributariesPlanResult<TResult>,
    options?: WriteTributariesOptions,
  ): Promise<WriteTributariesResult<TResult>>;
  reconcileImmuneCapacity(nowMs?: number): Promise<void>;
  markEffectiveRecall(id: string, recalledAt?: number): Promise<MarkEffectiveRecallResult>;
  dampTributary(
    id: string,
    reason?: string,
    updatedAt?: number,
    meta?: DampTributaryMeta,
  ): Promise<Tributary>;
  markMerged(
    id: string,
    reason: string,
    updatedAt?: number,
    meta?: MarkMergedMeta,
  ): Promise<Tributary>;
  reopenTributary(id: string, options: ReopenTributaryOptions): Promise<Tributary>;
  applyTurnDecisions(options?: ApplyTurnDecisionsOptions): Promise<ApplyTurnDecisionsResult>;
  listActiveTributaries(options?: { conversation?: string }): Promise<Tributary[]>;
}

export declare function writeQueueKey(filePath: string, platform?: string): string;
export declare function waitForPendingWrite(filePath: string): Promise<unknown> | undefined;

export declare function withCrossProcessFileLock<T>(
  filePath: string,
  task: () => Promise<T> | T,
  options?: FileLockOptions,
): Promise<T>;

export declare function enqueueWrite<T>(
  filePath: string,
  task: () => Promise<T> | T,
  lockOptions?: FileLockOptions,
): Promise<T>;

export declare function resolveRiverRoot(root?: string): string;

export declare function validRiverFollowUp(
  parent: Partial<Tributary> | null | undefined,
  child: Partial<Tributary> | null | undefined,
  nowMs?: number,
): boolean;

export declare function createRiverStore(options?: {
  root?: string;
  immuneLimits?: ImmuneLimits;
}): RiverStore;

export declare const upsertTributary: RiverStore['upsertTributary'];
export declare const markEffectiveRecall: RiverStore['markEffectiveRecall'];
export declare const dampTributary: RiverStore['dampTributary'];
export declare const markMerged: RiverStore['markMerged'];
export declare const reopenTributary: RiverStore['reopenTributary'];
export declare const applyTurnDecisions: RiverStore['applyTurnDecisions'];
export declare const listActiveTributaries: RiverStore['listActiveTributaries'];
export declare const getTributary: RiverStore['getTributary'];
export declare const listAllTributaries: RiverStore['listAllTributaries'];
