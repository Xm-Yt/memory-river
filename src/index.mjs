/**
 * Memory River (记忆长河) v0.3.0 — 4-op 统一公开门面 (index.mjs)
 *
 * 1. 暴露一等公民 4-op 实例 API：`createMemoryRiver()` -> `{ write, recall, update, delete }`
 *    及 3 个用户边界动作别名 `{ forget, quiet, restore }`。
 * 2. 导出独立的 3 个用户边界动作：`forgetMemory` / `quietMemory` / `restoreMemory`。
 * 3. 100% 向后兼容 v0.2.2：完整重导出 `./river-bridge.mjs` 所有公开符号。
 */

import {
  BOUNDARY_ERROR_CODES,
  forgetMemory,
  quietMemory,
  restoreMemory,
} from './river-boundaries.mjs';
import { recallColdArchive } from './river-cold-archive.mjs';
import {
  isDeleted,
  isTributaryDeleted,
  loadDeletionIndex,
} from './river-deletions.mjs';
import { normalizeRiverFactKey, resolveImmuneLimits } from './river-policy.mjs';
import { recallTributaries } from './river-recall.mjs';
import { createRiverStore } from './river-store.mjs';

export * from './river-bridge.mjs';
export {
  BOUNDARY_ERROR_CODES,
  forgetMemory,
  quietMemory,
  restoreMemory,
};

const PATCHABLE_FIELDS = [
  'summary',
  'quote',
  'tags',
  'importance',
  'emotion_peak',
  'decay_policy',
  'fact_key',
  'valid_to',
  'state_reason',
  'occurred_date',
];

function normalizeWriteEntry(entry, { defaultConversation, nowMs }) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError('write entry must be a plain object');
  }
  const conversation = String(entry.conversation ?? defaultConversation ?? '').trim();
  const normalized = {
    ...entry,
    conversation,
    occurred_at: entry.occurred_at ?? nowMs,
  };
  if (normalized.fact_key !== undefined && normalized.fact_key !== null) {
    normalized.fact_key = normalizeRiverFactKey(normalized.fact_key);
  } else if (normalized.factKey !== undefined && normalized.factKey !== null) {
    normalized.fact_key = normalizeRiverFactKey(normalized.factKey);
    delete normalized.factKey;
  }
  return normalized;
}

/**
 * 创建 Memory River 实例，暴露 4-op (`write` / `recall` / `update` / `delete`) 与 3 个边界动作。
 */
export function createMemoryRiver({
  root,
  store,
  conversation: defaultConversation = 'default',
  modeConfig,
  immuneLimits,
} = {}) {
  const activeStore = store ?? createRiverStore({ root, immuneLimits: immuneLimits ?? resolveImmuneLimits() });
  const resolvedRoot = root ?? activeStore.root;

  /**
   * Write: 写入单条或批量支流（写入前核对删除账本，已硬删的 id/fact_key 严格拒绝复活）。
   */
  async function write(input, options = {}) {
    const nowMs = options.nowMs ?? Date.now();
    const convDefault = options.conversation ?? defaultConversation;

    let deletionIndex;
    try {
      deletionIndex = options.deletionIndex ?? await loadDeletionIndex({ root: options.deletionRoot ?? resolvedRoot, readOnly: true });
    } catch (err) {
      return {
        ok: false,
        action: 'write',
        errorCode: BOUNDARY_ERROR_CODES.DELETION_LEDGER_UNAVAILABLE,
        error: String(err?.message ?? err),
      };
    }

    if (Array.isArray(input)) {
      const accepted = [];
      const rejected = [];
      for (const item of input) {
        const normalized = normalizeWriteEntry(item, { defaultConversation: convDefault, nowMs });
        if (isTributaryDeleted(deletionIndex, normalized, { conversation: normalized.conversation })) {
          rejected.push({
            id: normalized.id ?? null,
            factKey: normalized.fact_key ?? null,
            errorCode: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER,
          });
          continue;
        }
        accepted.push(normalized);
      }
      let written = [];
      if (accepted.length > 0) {
        const res = await activeStore.writeTributaries((latest) => {
          const existingById = new Map(latest.map((row) => [row.id, row]));
          const toWrite = [];
          const batchRejected = [];
          for (const candidate of accepted) {
            const prev = existingById.get(candidate.id);
            if (prev) {
              const prevConv = String(prev.conversation ?? '').trim();
              if (prevConv !== candidate.conversation) {
                batchRejected.push({
                  id: candidate.id ?? null,
                  factKey: candidate.fact_key ?? null,
                  errorCode: BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH,
                });
                continue;
              }
              if (isTributaryDeleted(deletionIndex, prev, { conversation: prevConv })) {
                batchRejected.push({
                  id: candidate.id ?? null,
                  factKey: candidate.fact_key ?? null,
                  errorCode: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER,
                });
                continue;
              }
            }
            toWrite.push(candidate);
            if (candidate.id) existingById.set(candidate.id, candidate);
          }
          return { entries: toWrite, result: { batchRejected } };
        }, { nowMs });
        written = res.rows ?? [];
        if (res.result?.batchRejected?.length) {
          rejected.push(...res.result.batchRejected);
        }
      }
      return {
        ok: rejected.length === 0,
        action: 'write',
        written,
        rejected,
      };
    }

    const normalized = normalizeWriteEntry(input, { defaultConversation: convDefault, nowMs });
    if (isTributaryDeleted(deletionIndex, normalized, { conversation: normalized.conversation })) {
      return {
        ok: false,
        action: 'write',
        id: normalized.id ?? null,
        factKey: normalized.fact_key ?? null,
        errorCode: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER,
        error: 'Refused to write tributary that is deleted in ledger',
      };
    }
    const writeRes = await activeStore.writeTributaries((latest) => {
      const prev = latest.find((row) => row.id === normalized.id);
      if (prev) {
        const prevConv = String(prev.conversation ?? '').trim();
        if (prevConv !== normalized.conversation) {
          return {
            entries: [],
            result: {
              conflict: BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH,
              existingConv: prevConv,
            },
          };
        }
        if (isTributaryDeleted(deletionIndex, prev, { conversation: prevConv })) {
          return {
            entries: [],
            result: { conflict: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER },
          };
        }
      }
      return { entries: [normalized], result: { ok: true } };
    }, { nowMs });
    if (writeRes.result?.conflict === BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH) {
      return {
        ok: false,
        action: 'write',
        id: normalized.id ?? null,
        factKey: normalized.fact_key ?? null,
        errorCode: BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH,
        error: `Tributary ${normalized.id} belongs to conversation ${writeRes.result.existingConv || '(empty)'}, not ${normalized.conversation}`,
      };
    }
    if (writeRes.result?.conflict === BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER) {
      return {
        ok: false,
        action: 'write',
        id: normalized.id ?? null,
        factKey: normalized.fact_key ?? null,
        errorCode: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER,
        error: 'Refused to write tributary that is deleted in ledger',
      };
    }
    return {
      ok: true,
      action: 'write',
      tributary: writeRes.rows[0],
    };
  }

  /**
   * Recall: 统一检索入口（自动加载并透传删除账本，支持热河道与可选冷档案）。
   */
  async function recall(queryOrOptions = '', options = {}) {
    const opts = typeof queryOrOptions === 'string'
      ? { ...options, query: queryOrOptions }
      : { ...(queryOrOptions ?? {}), ...options };

    const query = String(opts.query ?? '');
    const conversation = String(opts.conversation ?? defaultConversation ?? '').trim();
    const nowMs = opts.nowMs ?? Date.now();
    const deletionRoot = opts.deletionRoot ?? resolvedRoot;

    let deletionIndex = opts.deletionIndex ?? null;
    if (!deletionIndex) {
      try {
        deletionIndex = await loadDeletionIndex({ root: deletionRoot, readOnly: true });
      } catch (err) {
        return {
          items: [],
          coldItems: [],
          prompt: '',
          diagnostics: {
            degraded: true,
            skippedReason: 'deletion_ledger_unavailable',
            deletionError: err?.code || 'DELETION_LEDGER_ERROR',
          },
        };
      }
    }

    const hot = await recallTributaries({
      root: resolvedRoot,
      conversation,
      query,
      nowMs,
      deletionIndex,
      deletionRoot,
      matchedTags: opts.matchedTags ?? [],
      allowDampedQuote: opts.allowDampedQuote ?? false,
      limit: opts.limit ?? 6,
      halfLifeHours: opts.halfLifeHours,
      decayFloor: opts.decayFloor,
      minTriggerScore: opts.minTriggerScore,
      minTaglessTextScore: opts.minTaglessTextScore,
      maxQueryChars: opts.maxQueryChars,
      retrievalBudget: opts.retrievalBudget ?? null,
      semanticMode: opts.semanticMode ?? modeConfig?.parsed?.semantic ?? 'off',
      semanticOptions: opts.semanticOptions ?? {},
      rerankMode: opts.rerankMode ?? modeConfig?.parsed?.rerank ?? 'off',
      rerankOptions: opts.rerankOptions ?? {},
      signal: opts.signal ?? null,
      deadlineMs: opts.deadlineMs ?? 0,
      prefetchedTributaries: opts.prefetchedTributaries ?? null,
    });

    const coldCfg = opts.coldArchive ?? {};
    const coldMode = String(coldCfg.mode ?? opts.coldMode ?? modeConfig?.parsed?.coldArchive ?? 'off').trim().toLowerCase();
    let cold = null;
    if ((coldMode === 'active' || coldMode === 'shadow') && (hot.items.length === 0 || opts.includeCold === true)) {
      cold = await recallColdArchive({
        root: resolvedRoot,
        conversation,
        query,
        mode: coldMode,
        deletionIndex,
        deletionRoot,
        preCos: coldCfg.preCos,
        topK: coldCfg.topK,
        rerankThreshold: coldCfg.rerankThreshold,
        maxItems: coldCfg.maxItems,
        embedTimeoutMs: coldCfg.embedTimeoutMs,
        rerankTimeoutMs: coldCfg.rerankTimeoutMs,
        embedFn: coldCfg.embedFn,
        fetchFn: coldCfg.fetchFn,
        baseUrl: coldCfg.baseUrl,
        model: coldCfg.model,
        apiKey: coldCfg.apiKey,
        env: coldCfg.env,
        retrievalBudget: opts.retrievalBudget ?? null,
      });
    }

    return {
      items: hot.items,
      coldItems: cold?.items ?? [],
      prompt: hot.prompt,
      diagnostics: {
        hot,
        cold,
        degraded: Boolean(hot.degraded || cold?.degraded),
      },
    };
  }

  /**
   * Update: 支持 quiet / restore / merge 动作与常规字段更新（均受删除账本保护防复活）。
   */
  async function update(target, patch = {}, options = {}) {
    const targetObj = typeof target === 'string' ? { id: target } : (target ?? {});
    const id = String(targetObj.id ?? '').trim();
    const rawConversation = targetObj.conversation ?? patch?.conversation ?? options?.conversation;
    const conversation = rawConversation !== undefined ? rawConversation : defaultConversation;
    const nowMs = patch?.nowMs ?? options?.nowMs ?? Date.now();
    const action = String(patch?.action ?? options?.action ?? '').trim().toLowerCase();

    if (action === 'quiet' || action === 'damp') {
      return quietMemory({
        root: resolvedRoot,
        store: activeStore,
        id,
        conversation,
        reason: patch?.reason ?? options?.reason ?? 'user_quiet',
        nowMs,
      });
    }

    if (action === 'restore' || action === 'reopen') {
      return restoreMemory({
        root: resolvedRoot,
        store: activeStore,
        id,
        conversation,
        reason: patch?.reason ?? options?.reason ?? 'user_restore',
        evidence: patch?.evidence ?? options?.evidence,
        nowMs,
      });
    }

    if (!id) {
      return {
        ok: false,
        action: action || 'update',
        errorCode: BOUNDARY_ERROR_CODES.INVALID_INPUT,
        error: 'update requires a non-empty target id',
      };
    }

    let deletionIndex;
    try {
      deletionIndex = await loadDeletionIndex({ root: resolvedRoot, readOnly: true });
    } catch (err) {
      return {
        ok: false,
        action: action || 'update',
        id,
        errorCode: BOUNDARY_ERROR_CODES.DELETION_LEDGER_UNAVAILABLE,
        error: String(err?.message ?? err),
      };
    }

    const existing = await activeStore.getTributary(id);
    const explicitConv = conversation !== undefined && conversation !== null ? String(conversation).trim() : '';
    const existingConv = existing ? String(existing.conversation ?? '').trim() : '';
    const resolvedConv = explicitConv || existingConv;

    if (existing && explicitConv && existingConv !== resolvedConv) {
      return {
        ok: false,
        action: action || 'update',
        id,
        errorCode: BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH,
        error: `Tributary ${id} belongs to conversation ${existingConv || '(empty)'}, not ${resolvedConv}`,
      };
    }

    const ledgerConv = existing ? existingConv : resolvedConv;

    if (action === 'merge') {
      const targetId = String(patch?.targetId ?? options?.targetId ?? '').trim();
      const targetExisting = targetId ? await activeStore.getTributary(targetId) : null;
      if (ledgerConv && (
        isDeleted(deletionIndex, { conversation: ledgerConv, target_type: 'tributary', target_id: id })
        || (existing && isTributaryDeleted(deletionIndex, existing, { conversation: ledgerConv }))
        || (targetId && isDeleted(deletionIndex, { conversation: ledgerConv, target_type: 'tributary', target_id: targetId }))
        || (targetExisting && isTributaryDeleted(deletionIndex, targetExisting, { conversation: String(targetExisting.conversation ?? '').trim() || ledgerConv }))
      )) {
        return {
          ok: false,
          action: 'merge',
          id,
          errorCode: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER,
          error: 'Target memory is permanently deleted in ledger',
        };
      }
      if (!existing) {
        return {
          ok: false,
          action: 'merge',
          id,
          errorCode: BOUNDARY_ERROR_CODES.NOT_FOUND,
          error: `Tributary not found: ${id}`,
        };
      }
      try {
        const tributary = await activeStore.markMerged(
          id,
          String(patch?.reason ?? options?.reason ?? '').trim() || 'user_merge',
          nowMs,
          { targetId, operator: patch?.operator ?? options?.operator ?? 'user-update' },
        );
        return { ok: true, action: 'merge', id, tributary };
      } catch (err) {
        return {
          ok: false,
          action: 'merge',
          id,
          errorCode: BOUNDARY_ERROR_CODES.INVALID_STATE,
          error: String(err?.message ?? err),
        };
      }
    }

    if (!existing) {
      if (ledgerConv && isDeleted(deletionIndex, { conversation: ledgerConv, target_type: 'tributary', target_id: id })) {
        return {
          ok: false,
          action: 'update',
          id,
          errorCode: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER,
          error: 'Target memory is permanently deleted in ledger',
        };
      }
      return {
        ok: false,
        action: 'update',
        id,
        errorCode: BOUNDARY_ERROR_CODES.NOT_FOUND,
        error: `Tributary not found: ${id}`,
      };
    }

    const nextFactKeyRaw = patch?.fact_key ?? patch?.factKey;
    const nextFactKey = nextFactKeyRaw !== undefined && nextFactKeyRaw !== null
      ? normalizeRiverFactKey(nextFactKeyRaw)
      : undefined;

    if (ledgerConv && (
      isDeleted(deletionIndex, { conversation: ledgerConv, target_type: 'tributary', target_id: id })
      || isTributaryDeleted(deletionIndex, existing, { conversation: ledgerConv })
      || (nextFactKey && isDeleted(deletionIndex, { conversation: ledgerConv, target_type: 'fact', target_id: nextFactKey }))
    )) {
      return {
        ok: false,
        action: 'update',
        id,
        errorCode: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER,
        error: 'Refused to update memory deleted in ledger',
      };
    }

    if (patch && Object.hasOwn(patch, 'occurred_at') && patch.occurred_at !== undefined && patch.occurred_at !== existing.occurred_at) {
      return {
        ok: false,
        action: 'update',
        id,
        errorCode: BOUNDARY_ERROR_CODES.INVALID_INPUT,
        error: 'occurred_at is immutable and cannot be modified via update',
      };
    }

    const updated = { ...existing, updated_at: nowMs };
    for (const field of PATCHABLE_FIELDS) {
      if (Object.hasOwn(patch, field) && patch[field] !== undefined) {
        updated[field] = field === 'fact_key' && patch[field] !== null
          ? normalizeRiverFactKey(patch[field])
          : patch[field];
      }
    }
    if (nextFactKey !== undefined && !Object.hasOwn(patch, 'fact_key')) {
      updated.fact_key = nextFactKey;
    }

    const tributary = await activeStore.upsertTributary(updated);
    return {
      ok: true,
      action: 'update',
      id,
      tributary,
    };
  }

  /**
   * Delete: 统一硬删除入口（委托 forgetMemory 写入哈希链账本并同步清理活跃状态）。
   */
  async function del(target, options = {}) {
    const targetObj = typeof target === 'string' ? { id: target } : (target ?? {});
    return forgetMemory({
      root: resolvedRoot,
      store: activeStore,
      conversation: defaultConversation,
      ...options,
      ...targetObj,
    });
  }

  return {
    root: resolvedRoot,
    store: activeStore,
    write,
    recall,
    update,
    delete: del,
    forget: (opts = {}) => forgetMemory({ root: resolvedRoot, store: activeStore, conversation: defaultConversation, ...opts }),
    quiet: (opts = {}) => quietMemory({ root: resolvedRoot, store: activeStore, conversation: defaultConversation, ...opts }),
    restore: (opts = {}) => restoreMemory({ root: resolvedRoot, store: activeStore, conversation: defaultConversation, ...opts }),
  };
}

export default {
  createMemoryRiver,
  BOUNDARY_ERROR_CODES,
  forgetMemory,
  quietMemory,
  restoreMemory,
};
