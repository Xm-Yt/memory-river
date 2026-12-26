/**
 * 记忆长河 · 三个用户边界动作 (river-boundaries.mjs)
 *
 * 原则：「可以暂时想不起来，但不能擅自决定用户不再重要。」
 *   1. forgetMemory  — 硬删除：写入哈希链删除账本（river-deletions），并同步将活跃支流降权，确保全链路零泄露、永不复活。
 *   2. quietMemory   — 静默降权：仅将支流置为 damped（不写删除账本），保留可审计记录但不再主动浮出。
 *   3. restoreMemory — 恢复记忆：先校验删除账本，若已在账本中硬删则严格 fail-closed 拒绝复活；否则受控重开为 active。
 */

import {
  appendDeletion,
  isDeleted,
  isTributaryDeleted,
  loadDeletionIndex,
} from './river-deletions.mjs';
import { normalizeRiverFactKey, resolveImmuneLimits } from './river-policy.mjs';
import { createRiverStore } from './river-store.mjs';

export const BOUNDARY_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  NOT_FOUND: 'NOT_FOUND',
  CONVERSATION_MISMATCH: 'CONVERSATION_MISMATCH',
  DELETED_IN_LEDGER: 'DELETED_IN_LEDGER',
  DELETION_LEDGER_UNAVAILABLE: 'DELETION_LEDGER_UNAVAILABLE',
  INVALID_STATE: 'INVALID_STATE',
});

function resolveTargetStore({ root, store, immuneLimits } = {}) {
  const activeStore = store ?? createRiverStore({ root, immuneLimits: immuneLimits ?? resolveImmuneLimits() });
  const resolvedRoot = root ?? activeStore.root;
  return { activeStore, resolvedRoot };
}

async function safeLoadDeletionIndex(root) {
  try {
    const index = await loadDeletionIndex({ root, readOnly: true });
    return { ok: true, index };
  } catch (err) {
    return {
      ok: false,
      errorCode: BOUNDARY_ERROR_CODES.DELETION_LEDGER_UNAVAILABLE,
      error: String(err?.message ?? err),
    };
  }
}

/**
 * 1. forgetMemory — 硬删除（写入不可逆哈希链账本 + 同步清理活跃态）。
 */
export async function forgetMemory({
  root,
  store,
  id,
  messageId,
  factKey,
  conversation,
  fingerprint,
  reason = '',
  opId,
  nowMs = Date.now(),
  immuneLimits,
} = {}) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  const cleanMsgId = typeof messageId === 'string' ? messageId.trim() : '';
  const cleanFactKey = typeof factKey === 'string' ? normalizeRiverFactKey(factKey) : '';

  let targetType = '';
  let targetId = '';
  if (cleanId) {
    targetType = 'tributary';
    targetId = cleanId;
  } else if (cleanMsgId) {
    targetType = 'message';
    targetId = cleanMsgId;
  } else if (cleanFactKey) {
    targetType = 'fact';
    targetId = cleanFactKey;
  } else {
    return {
      ok: false,
      action: 'forget',
      errorCode: BOUNDARY_ERROR_CODES.INVALID_INPUT,
      error: 'forgetMemory requires id, messageId, or factKey',
    };
  }

  const { activeStore, resolvedRoot } = resolveTargetStore({ root, store, immuneLimits });
  const existing = targetType === 'tributary' ? await activeStore.getTributary(targetId) : null;
  const explicitConv = conversation !== undefined && conversation !== null ? String(conversation).trim() : '';
  const existingConv = existing ? String(existing.conversation ?? '').trim() : '';
  const resolvedConv = explicitConv || existingConv;
  if (existing && explicitConv && existingConv !== resolvedConv) {
    return {
      ok: false,
      action: 'forget',
      targetType,
      targetId,
      conversation: resolvedConv,
      errorCode: BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH,
      error: `Tributary ${targetId} belongs to conversation ${existingConv || '(empty)'}, not ${resolvedConv}`,
    };
  }
  const ledgerConv = existing ? existingConv : resolvedConv;
  if (!ledgerConv) {
    return {
      ok: false,
      action: 'forget',
      errorCode: BOUNDARY_ERROR_CODES.INVALID_INPUT,
      error: 'conversation is required',
    };
  }

  const ledgerLoad = await safeLoadDeletionIndex(resolvedRoot);
  if (!ledgerLoad.ok) {
    return {
      ok: false,
      action: 'forget',
      targetType,
      targetId,
      conversation: ledgerConv,
      errorCode: ledgerLoad.errorCode,
      error: ledgerLoad.error,
    };
  }
  const index = ledgerLoad.index;
  const cleanOpId = String(opId ?? '').trim();
  const effectiveOpId = cleanOpId || `forget:${ledgerConv}:${targetType}:${targetId}`;

  const alreadyDeleted = isDeleted(index, {
    conversation: ledgerConv,
    target_type: targetType,
    target_id: targetId,
  }) || Boolean(cleanOpId && index.byOpId.has(cleanOpId));

  const effectiveFingerprint = fingerprint !== undefined
    ? fingerprint
    : (existing?.fact_fingerprint ?? existing?.fingerprint ?? null);

  const cleanReason = String(reason ?? '').trim();
  const ledgerEntry = await appendDeletion({
    op_id: effectiveOpId,
    conversation: ledgerConv,
    target_type: targetType,
    target_id: targetId,
    fingerprint: effectiveFingerprint,
    deleted_at: nowMs,
  }, { root: resolvedRoot });

  const dampReason = cleanReason || 'forgotten_by_user';
  if (targetType === 'tributary' && existing && existing.flow_state === 'active') {
    await activeStore.dampTributary(existing.id, dampReason, nowMs, {
      operator: 'user-forget',
      evidence: cleanReason || `ledger:${ledgerEntry.op_id}`,
    });
  } else if (targetType === 'fact' || targetType === 'message') {
    const latestLoad = await safeLoadDeletionIndex(resolvedRoot);
    const activeRows = await activeStore.listActiveTributaries({ conversation: ledgerConv });
    for (const row of activeRows) {
      const matchedFact = targetType === 'fact'
        && normalizeRiverFactKey(row.fact_key ?? row.factKey ?? '') === targetId;
      const matchedByIndex = latestLoad.ok && isTributaryDeleted(latestLoad.index, row, { conversation: ledgerConv });
      if (matchedFact || matchedByIndex) {
        await activeStore.dampTributary(row.id, dampReason, nowMs, {
          operator: 'user-forget',
          evidence: cleanReason || `ledger:${ledgerEntry.op_id}`,
        });
      }
    }
  }

  return {
    ok: true,
    action: 'forget',
    targetType,
    targetId,
    conversation: ledgerConv,
    alreadyDeleted,
    ledgerEntry,
  };
}

/**
 * 2. quietMemory — 静默降权（仅切换为 damped，不写删除账本）。
 */
export async function quietMemory({
  root,
  store,
  id,
  conversation,
  reason = 'user_quiet',
  nowMs = Date.now(),
  immuneLimits,
} = {}) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId) {
    return {
      ok: false,
      action: 'quiet',
      errorCode: BOUNDARY_ERROR_CODES.INVALID_INPUT,
      error: 'quietMemory requires a non-empty id',
    };
  }

  const { activeStore, resolvedRoot } = resolveTargetStore({ root, store, immuneLimits });
  const existing = await activeStore.getTributary(cleanId);
  const explicitConv = conversation !== undefined && conversation !== null ? String(conversation).trim() : '';
  const existingConv = existing ? String(existing.conversation ?? '').trim() : '';
  const resolvedConv = explicitConv || existingConv;

  if (existing && explicitConv && existingConv !== resolvedConv) {
    return {
      ok: false,
      action: 'quiet',
      id: cleanId,
      errorCode: BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH,
      error: `Tributary ${cleanId} belongs to conversation ${existingConv || '(empty)'}, not ${resolvedConv}`,
    };
  }

  const ledgerLoad = await safeLoadDeletionIndex(resolvedRoot);
  if (!ledgerLoad.ok) {
    return {
      ok: false,
      action: 'quiet',
      id: cleanId,
      errorCode: ledgerLoad.errorCode,
      error: ledgerLoad.error,
    };
  }
  const index = ledgerLoad.index;
  const ledgerConv = existing ? existingConv : resolvedConv;

  if (ledgerConv && (
    isDeleted(index, { conversation: ledgerConv, target_type: 'tributary', target_id: cleanId })
    || (existing && isTributaryDeleted(index, existing, { conversation: ledgerConv }))
  )) {
    return {
      ok: false,
      action: 'quiet',
      id: cleanId,
      errorCode: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER,
      error: 'Target memory is permanently deleted in ledger',
    };
  }

  if (!existing) {
    return {
      ok: false,
      action: 'quiet',
      id: cleanId,
      errorCode: BOUNDARY_ERROR_CODES.NOT_FOUND,
      error: `Tributary not found: ${cleanId}`,
    };
  }

  if (existing.flow_state === 'damped') {
    return {
      ok: true,
      action: 'quiet',
      id: cleanId,
      alreadyQuiet: true,
      tributary: existing,
    };
  }

  const cleanReason = String(reason ?? '').trim() || 'user_quiet';
  try {
    const tributary = await activeStore.dampTributary(cleanId, cleanReason, nowMs, {
      operator: 'user-quiet',
      evidence: cleanReason,
    });
    return {
      ok: true,
      action: 'quiet',
      id: cleanId,
      alreadyQuiet: false,
      tributary,
    };
  } catch (err) {
    return {
      ok: false,
      action: 'quiet',
      id: cleanId,
      errorCode: BOUNDARY_ERROR_CODES.INVALID_STATE,
      error: String(err?.message ?? err),
    };
  }
}

/**
 * 3. restoreMemory — 恢复记忆（先检查删除账本，已硬删者严格 fail-closed 拒绝复活）。
 */
export async function restoreMemory({
  root,
  store,
  id,
  conversation,
  reason = 'user_restore',
  evidence,
  nowMs = Date.now(),
  immuneLimits,
} = {}) {
  const cleanId = typeof id === 'string' ? id.trim() : '';
  if (!cleanId) {
    return {
      ok: false,
      action: 'restore',
      errorCode: BOUNDARY_ERROR_CODES.INVALID_INPUT,
      error: 'restoreMemory requires a non-empty id',
    };
  }

  const { activeStore, resolvedRoot } = resolveTargetStore({ root, store, immuneLimits });
  const existing = await activeStore.getTributary(cleanId);
  const explicitConv = conversation !== undefined && conversation !== null ? String(conversation).trim() : '';
  const existingConv = existing ? String(existing.conversation ?? '').trim() : '';
  const resolvedConv = explicitConv || existingConv;

  if (existing && explicitConv && existingConv !== resolvedConv) {
    return {
      ok: false,
      action: 'restore',
      id: cleanId,
      errorCode: BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH,
      error: `Tributary ${cleanId} belongs to conversation ${existingConv || '(empty)'}, not ${resolvedConv}`,
    };
  }

  const ledgerLoad = await safeLoadDeletionIndex(resolvedRoot);
  if (!ledgerLoad.ok) {
    return {
      ok: false,
      action: 'restore',
      id: cleanId,
      errorCode: ledgerLoad.errorCode,
      error: ledgerLoad.error,
    };
  }
  const index = ledgerLoad.index;
  const ledgerConv = existing ? existingConv : resolvedConv;

  if (ledgerConv && (
    isDeleted(index, { conversation: ledgerConv, target_type: 'tributary', target_id: cleanId })
    || (existing && isTributaryDeleted(index, existing, { conversation: ledgerConv }))
  )) {
    return {
      ok: false,
      action: 'restore',
      id: cleanId,
      errorCode: BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER,
      error: 'Refused to resurrect memory deleted in ledger',
    };
  }

  if (!existing) {
    return {
      ok: false,
      action: 'restore',
      id: cleanId,
      errorCode: BOUNDARY_ERROR_CODES.NOT_FOUND,
      error: `Tributary not found: ${cleanId}`,
    };
  }

  if (existing.flow_state === 'active') {
    return {
      ok: true,
      action: 'restore',
      id: cleanId,
      alreadyActive: true,
      tributary: existing,
    };
  }

  const cleanReason = String(reason ?? '').trim() || 'user_restore';
  const cleanEvidence = String(evidence ?? '').trim() || cleanReason;
  try {
    const tributary = await activeStore.reopenTributary(cleanId, {
      reason: cleanReason,
      evidence: cleanEvidence,
      operator: 'user-restore',
      updatedAt: nowMs,
    });
    return {
      ok: true,
      action: 'restore',
      id: cleanId,
      alreadyActive: false,
      tributary,
    };
  } catch (err) {
    return {
      ok: false,
      action: 'restore',
      id: cleanId,
      errorCode: BOUNDARY_ERROR_CODES.INVALID_STATE,
      error: String(err?.message ?? err),
    };
  }
}

export default {
  BOUNDARY_ERROR_CODES,
  forgetMemory,
  quietMemory,
  restoreMemory,
};
