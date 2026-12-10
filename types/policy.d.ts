import type { ImmuneLimits, Tributary } from './store.js';

export declare function normalizeRiverFactKey(value: unknown): string;
export declare function isTributaryExpired(row: Pick<Tributary, 'valid_to'> | null | undefined, nowMs?: number): boolean;
export declare function isActiveTributary(
  row: Pick<Tributary, 'flow_state' | 'superseded_by' | 'valid_to'> | null | undefined,
  nowMs?: number,
): boolean;

export declare const TEMPORARY_EXCEPTION_CUE: RegExp;
export declare function isTemporaryExceptionText(text: unknown): boolean;

export type SupersedeUpdate = {
  id: string;
  valid_to: number;
  superseded_by: string;
  updated_at: number;
};

export declare function buildSupersedeUpdates(
  rows: ReadonlyArray<Pick<Tributary, 'id'>> | null | undefined,
  replacementId: string,
  nowMs: number,
): SupersedeUpdate[];

/** Normalizes legacy string and current array values to trimmed, unique IDs. */
export declare function normalizeSupersedeIds(value: unknown): string[];
export declare function resolveImmuneLimits(env?: Record<string, string | undefined>): ImmuneLimits;
export declare function enforceImmuneLimits(map: Map<string, Tributary>, limits: ImmuneLimits, nowMs: number): boolean;
