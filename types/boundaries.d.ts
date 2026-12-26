import type { DeletionEntry, DeletionTargetType } from './deletions.js';
import type { ImmuneLimits, RiverStore, Tributary } from './store.js';

export declare const BOUNDARY_ERROR_CODES: Readonly<{
  INVALID_INPUT: 'INVALID_INPUT';
  NOT_FOUND: 'NOT_FOUND';
  CONVERSATION_MISMATCH: 'CONVERSATION_MISMATCH';
  DELETED_IN_LEDGER: 'DELETED_IN_LEDGER';
  DELETION_LEDGER_UNAVAILABLE: 'DELETION_LEDGER_UNAVAILABLE';
  INVALID_STATE: 'INVALID_STATE';
}>;

export type BoundaryErrorCode = (typeof BOUNDARY_ERROR_CODES)[keyof typeof BOUNDARY_ERROR_CODES];

export interface ForgetMemoryOptions {
  root?: string;
  store?: RiverStore;
  id?: string;
  messageId?: string;
  factKey?: string;
  conversation?: string;
  fingerprint?: string | null;
  reason?: string;
  opId?: string;
  nowMs?: number;
  immuneLimits?: ImmuneLimits;
}

export type ForgetMemoryResult =
  | {
      ok: true;
      action: 'forget';
      targetType: DeletionTargetType;
      targetId: string;
      conversation: string;
      alreadyDeleted: boolean;
      ledgerEntry: DeletionEntry;
    }
  | {
      ok: false;
      action: 'forget';
      targetType?: DeletionTargetType;
      targetId?: string;
      conversation?: string;
      errorCode: BoundaryErrorCode;
      error: string;
    };

export interface QuietMemoryOptions {
  root?: string;
  store?: RiverStore;
  id: string;
  conversation?: string;
  reason?: string;
  nowMs?: number;
  immuneLimits?: ImmuneLimits;
}

export type QuietMemoryResult =
  | {
      ok: true;
      action: 'quiet';
      id: string;
      alreadyQuiet: boolean;
      tributary: Tributary;
    }
  | {
      ok: false;
      action: 'quiet';
      id?: string;
      errorCode: BoundaryErrorCode;
      error: string;
    };

export interface RestoreMemoryOptions {
  root?: string;
  store?: RiverStore;
  id: string;
  conversation?: string;
  reason?: string;
  evidence?: string;
  nowMs?: number;
  immuneLimits?: ImmuneLimits;
}

export type RestoreMemoryResult =
  | {
      ok: true;
      action: 'restore';
      id: string;
      alreadyActive: boolean;
      tributary: Tributary;
    }
  | {
      ok: false;
      action: 'restore';
      id?: string;
      errorCode: BoundaryErrorCode;
      error: string;
    };

export declare function forgetMemory(options?: ForgetMemoryOptions): Promise<ForgetMemoryResult>;
export declare function quietMemory(options?: QuietMemoryOptions): Promise<QuietMemoryResult>;
export declare function restoreMemory(options?: RestoreMemoryOptions): Promise<RestoreMemoryResult>;

declare const _default: {
  BOUNDARY_ERROR_CODES: typeof BOUNDARY_ERROR_CODES;
  forgetMemory: typeof forgetMemory;
  quietMemory: typeof quietMemory;
  restoreMemory: typeof restoreMemory;
};

export default _default;
