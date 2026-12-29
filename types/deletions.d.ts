export declare const GOVERNANCE_DIR_NAME = 'memory-governance';
export declare const LEDGER_FILENAME = 'river-deletions.jsonl';
export declare const CHECKPOINT_FILENAME = 'river-deletions.checkpoint.json';
export declare const GENESIS_HASH: string;
export declare const TARGET_TYPES: readonly ['tributary', 'message', 'fact'];

export type DeletionTargetType = 'tributary' | 'message' | 'fact';

export declare const DELETION_ERROR_CODES: Readonly<{
  INVALID_INPUT: 'DELETION_INVALID_INPUT';
  INVALID_QUERY: 'DELETION_INVALID_QUERY';
  INVALID_INDEX: 'DELETION_INVALID_INDEX';
  INVALID_FILE: 'DELETION_LEDGER_INVALID_FILE';
  LEDGER_MISSING: 'DELETION_LEDGER_MISSING';
  LEDGER_ROLLBACK: 'DELETION_LEDGER_ROLLBACK';
  INCOMPLETE_TAIL: 'DELETION_LEDGER_INCOMPLETE_TAIL';
  CORRUPT_JSON: 'DELETION_LEDGER_CORRUPT_JSON';
  INVALID_ENTRY: 'DELETION_LEDGER_INVALID_ENTRY';
  SEQ_GAP: 'DELETION_LEDGER_SEQ_GAP';
  DUPLICATE_OP_ID: 'DELETION_LEDGER_DUPLICATE_OP_ID';
  OP_ID_CONFLICT: 'OP_ID_CONFLICT';
  HASH_CHAIN_BROKEN: 'DELETION_LEDGER_HASH_CHAIN_BROKEN';
  HASH_MISMATCH: 'DELETION_LEDGER_HASH_MISMATCH';
  CHECKPOINT_MISSING: 'DELETION_CHECKPOINT_MISSING';
  CHECKPOINT_CORRUPT: 'DELETION_CHECKPOINT_CORRUPT';
  CHECKPOINT_HASH_MISMATCH: 'DELETION_CHECKPOINT_HASH_MISMATCH';
  CHECKPOINT_LAG_EXCEEDED: 'DELETION_CHECKPOINT_LAG_EXCEEDED';
  WRITE_FAILED: 'DELETION_LEDGER_WRITE_FAILED';
}>;

export type DeletionErrorCode = (typeof DELETION_ERROR_CODES)[keyof typeof DELETION_ERROR_CODES];

export interface DeletionPathOptions {
  root?: string;
  dataDir?: string;
  governanceDir?: string;
}

export interface DeletionPaths {
  root: string;
  governanceDir: string;
  ledgerPath: string;
  checkpointPath: string;
}

export interface DeletionEntryInput {
  op_id: string;
  conversation: string;
  target_type: DeletionTargetType;
  target_id: string;
  fingerprint?: string | null;
  deleted_at?: number | string;
  root?: string;
  dataDir?: string;
  governanceDir?: string;
}

export interface DeletionEntry {
  seq: number;
  op_id: string;
  conversation: string;
  target_type: DeletionTargetType;
  target_id: string;
  fingerprint: string | null;
  deleted_at: number | string;
  prev_hash: string;
  entry_hash: string;
}

export interface DeletionCheckpoint {
  last_seq: number;
  last_hash: string;
  updated_at: number | string;
}

export interface DeletionLedgerVerificationResult extends DeletionPaths {
  ok: true;
  exists: boolean;
  last_seq: number;
  last_hash: string;
  count: number;
  rolledForward: boolean;
  previousCheckpoint?: DeletionCheckpoint | null;
  checkpoint: DeletionCheckpoint | null;
  entries: DeletionEntry[];
}

export interface DeletionQuery {
  conversation: string;
  target_type?: DeletionTargetType | null;
  target_id?: string | null;
  fact_key?: string | null;
  factKey?: string | null;
  fingerprint?: string | null;
  root?: string;
  dataDir?: string;
  governanceDir?: string;
}

export interface DeletionIndex extends DeletionPaths {
  last_seq: number;
  last_hash: string;
  count: number;
  exists: boolean;
  rolledForward: boolean;
  checkpoint: Readonly<DeletionCheckpoint> | null;
  entries: ReadonlyArray<Readonly<DeletionEntry>>;
  byOpId: Map<string, Readonly<DeletionEntry>>;
  byTargetKey: Map<string, Readonly<DeletionEntry>>;
  byFactKey: Map<string, Readonly<DeletionEntry>>;
  byTypedFingerprint: Map<string, Readonly<DeletionEntry>>;
  byConversationFingerprint: Map<string, Readonly<DeletionEntry>>;
  isDeleted(query: DeletionQuery): boolean;
}

export interface MessageDeletedQuery {
  conversation?: string;
  messageId?: string | null;
  sourceKey?: string | null;
  fingerprint?: string | null;
}

export interface TributaryDeletionTarget {
  id?: string | null;
  conversation?: string | null;
  fact_key?: string | null;
  factKey?: string | null;
  fingerprint?: string | null;
  fact_fingerprint?: string | null;
  source_message_ids?: string[];
  source_message_id?: string | null;
  source_id?: string | null;
  source_key?: string | null;
  source_message_key?: string | null;
}

export declare function resolveDeletionPaths(
  options?: string | DeletionPathOptions,
): DeletionPaths;

export declare function canonicalDeletionPayload(
  entry: Omit<DeletionEntry, 'entry_hash'>,
): string;

export declare function computeDeletionEntryHash(
  entry: Omit<DeletionEntry, 'entry_hash'>,
): string;

export declare function verifyDeletionLedger(
  options?: DeletionPathOptions & { readOnly?: boolean },
): Promise<DeletionLedgerVerificationResult>;

export declare function appendDeletion(
  input: DeletionEntryInput,
  options?: string | DeletionPathOptions,
): Promise<DeletionEntry>;

export declare function loadDeletionIndex(
  options?: DeletionPathOptions & { readOnly?: boolean },
): Promise<DeletionIndex>;

export declare function withDeletionLedgerLock<T>(
  options: (DeletionPathOptions & { readOnly?: boolean; staleMs?: number; timeoutMs?: number }) | ((index: DeletionIndex) => Promise<T> | T),
  fn?: (index: DeletionIndex) => Promise<T> | T,
): Promise<T>;

export declare function isDeleted(index: DeletionIndex, query: DeletionQuery): boolean;
export declare function isDeleted(query: DeletionQuery, index: DeletionIndex): boolean;
export declare function isDeleted(
  query: DeletionQuery,
  options?: string | DeletionPathOptions,
): Promise<boolean>;

export declare function isMessageDeleted(
  index: DeletionIndex | null | undefined,
  query?: MessageDeletedQuery,
): boolean;

export declare function isTributaryDeleted(
  index: DeletionIndex | null | undefined,
  tributary: TributaryDeletionTarget | null | undefined,
  options?: { conversation?: string },
): boolean;

declare const _default: {
  GOVERNANCE_DIR_NAME: typeof GOVERNANCE_DIR_NAME;
  LEDGER_FILENAME: typeof LEDGER_FILENAME;
  CHECKPOINT_FILENAME: typeof CHECKPOINT_FILENAME;
  GENESIS_HASH: typeof GENESIS_HASH;
  TARGET_TYPES: typeof TARGET_TYPES;
  DELETION_ERROR_CODES: typeof DELETION_ERROR_CODES;
  resolveDeletionPaths: typeof resolveDeletionPaths;
  canonicalDeletionPayload: typeof canonicalDeletionPayload;
  computeDeletionEntryHash: typeof computeDeletionEntryHash;
  verifyDeletionLedger: typeof verifyDeletionLedger;
  appendDeletion: typeof appendDeletion;
  loadDeletionIndex: typeof loadDeletionIndex;
  withDeletionLedgerLock: typeof withDeletionLedgerLock;
  isDeleted: typeof isDeleted;
  isMessageDeleted: typeof isMessageDeleted;
  isTributaryDeleted: typeof isTributaryDeleted;
};

export default _default;
