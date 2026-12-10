import type { RiverMode } from './bridge.js';
import type { RiverEmbeddingFunction } from './recall.js';
import type { DecayPolicy, Tributary } from './store.js';

export interface SyncTributaryVectorOptions {
  root?: string;
  tributary?: Partial<Tributary>;
  embedFn?: RiverEmbeddingFunction;
  embedTimeoutMs?: number;
  model?: string;
  nowMs?: number;
}

export interface SyncTributaryVectorResult {
  vectorUpdated: boolean;
  vectorPending: boolean;
  vectorError?: string;
}

export interface SyncWriteMemoryToRiverOptions {
  conversation?: string;
  subject?: string;
  fact?: string;
  opId?: string;
  turnKey?: string;
  nowMs?: number;
  dataDir?: string;
  riverRoot?: string;
  modeFile?: string;
  env?: Record<string, string | undefined>;
  decayPolicy?: DecayPolicy;
  decayPolicySetBy?: string;
  embedFn?: RiverEmbeddingFunction;
  embedTimeoutMs?: number;
  model?: string;
}

export type SyncWriteMemoryToRiverResult =
  | { ok: true; synced: false; reason: 'river_not_active'; mode: RiverMode; op_id: string }
  | { ok: false; synced: false; reason: string; op_id: string }
  | ({
      ok: true;
      synced: boolean;
      op_id: string;
      id: string;
      tags: string[];
      decay_policy?: DecayPolicy;
      supersedes?: string[];
      temporaryException?: true;
      duplicate?: true;
      reason?: 'text_duplicate';
      matchedId?: string;
      decayUpgraded?: true;
    } & SyncTributaryVectorResult);

export interface WriteMemoryAndSyncRiverOptions extends SyncWriteMemoryToRiverOptions {
  file: string;
  line: string;
  subject: string;
  fact: string;
  decayPolicy?: 'slow' | 'immune';
  sync?: (options: SyncWriteMemoryToRiverOptions) => SyncWriteMemoryToRiverResult | Promise<SyncWriteMemoryToRiverResult>;
}

export type WriteMemoryAndSyncRiverResult =
  | { ok: false; op_id: string; syncStatus: 'stale_operation'; retryable: false }
  | { ok: false; syncStatus: 'not_started'; reason: string }
  | ({
      ok: boolean;
      wrote: string;
      memoryWritten: true;
      op_id: string;
      syncStatus: 'failed' | 'inactive' | 'synced';
      degraded: boolean;
      retryable: boolean;
      riverSync: SyncWriteMemoryToRiverResult;
    } & ({ unchanged: true } | { updated: boolean }));

export declare function extractMemoryTags(subject?: string, fact?: string): string[];
export declare function syncTributaryVector(options?: SyncTributaryVectorOptions): Promise<SyncTributaryVectorResult>;
export declare function syncWriteMemoryToRiver(options?: SyncWriteMemoryToRiverOptions): Promise<SyncWriteMemoryToRiverResult>;
export declare function writeMemoryAndSyncRiver(options: WriteMemoryAndSyncRiverOptions): Promise<WriteMemoryAndSyncRiverResult>;
