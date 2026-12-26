import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  BOUNDARY_ERROR_CODES,
  forgetMemory,
  quietMemory,
  restoreMemory,
} from '../src/river-boundaries.mjs';
import { composeRiver } from '../src/river-bridge.mjs';
import { verifyDeletionLedger } from '../src/river-deletions.mjs';
import { recallTributaries } from '../src/river-recall.mjs';
import { createRiverStore } from '../src/river-store.mjs';

async function tempRoot(t, prefix = 'memory-river-boundaries-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('quietMemory and restoreMemory transition damped <-> active without writing deletion ledger', async (t) => {
  const root = await tempRoot(t);
  const store = createRiverStore({ root });
  const conversation = 'private:user-1';
  const nowMs = Date.UTC(2026, 11, 6, 10, 0, 0);

  await store.upsertTributary({
    id: 'trib-quiet-1',
    conversation,
    tags: ['散步'],
    summary: '周末习惯去河边步道散步半小时',
    quote: '周末去河边步道走一圈很放松',
    occurred_at: nowMs - 3_600_000,
    importance: 4,
    emotion_peak: 0.7,
    flow_state: 'active',
  });

  const q1 = await quietMemory({ root, store, id: 'trib-quiet-1', reason: '暂时别提散步', nowMs });
  assert.equal(q1.ok, true);
  assert.equal(q1.action, 'quiet');
  assert.equal(q1.alreadyQuiet, false);
  assert.equal(q1.tributary.flow_state, 'damped');

  // Quiet again is idempotent
  const q2 = await quietMemory({ root, store, id: 'trib-quiet-1', nowMs: nowMs + 1000 });
  assert.equal(q2.ok, true);
  assert.equal(q2.alreadyQuiet, true);

  // Should not write to deletion ledger
  const ledgerState = await verifyDeletionLedger({ root, readOnly: true });
  assert.equal(ledgerState.exists, false);
  assert.equal(ledgerState.count, 0);

  // Recalled items exclude damped tributary
  const duringQuiet = await recallTributaries({
    root,
    conversation,
    query: '还记得河边步道散步吗',
    nowMs: nowMs + 2000,
  });
  assert.equal(duringQuiet.items.length, 0);

  // Restore brings tributary back to active
  const r1 = await restoreMemory({
    root,
    store,
    id: 'trib-quiet-1',
    reason: '重新开启散步记忆',
    nowMs: nowMs + 3000,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.action, 'restore');
  assert.equal(r1.alreadyActive, false);
  assert.equal(r1.tributary.flow_state, 'active');

  const afterRestore = await recallTributaries({
    root,
    conversation,
    query: '还记得河边步道散步吗',
    nowMs: nowMs + 4000,
  });
  assert.deepEqual(afterRestore.items.map((x) => x.id), ['trib-quiet-1']);
});

test('forgetMemory writes hash-chain ledger, damps active tributary, and blocks quiet/restore fail-closed', async (t) => {
  const root = await tempRoot(t);
  const store = createRiverStore({ root });
  const conversation = 'desktop:main';
  const nowMs = Date.UTC(2026, 11, 6, 11, 0, 0);

  await writeFile(join(root, 'MAIN-RIVER.md'), '# Persona\nBe concise.');
  await store.upsertTributary({
    id: 'trib-forget-1',
    conversation,
    tags: ['隐私'],
    summary: '曾经住过的老小区门牌信息',
    quote: '以前住在梧桐巷旧院',
    fact_key: 'old-home-address',
    occurred_at: nowMs - 3_600_000,
    importance: 5,
    emotion_peak: 0.8,
    flow_state: 'active',
  });

  const f1 = await forgetMemory({
    root,
    store,
    id: 'trib-forget-1',
    reason: '用户要求彻底删除旧住址',
    opId: 'op-forget-addr-1',
    nowMs,
  });
  assert.equal(f1.ok, true);
  assert.equal(f1.action, 'forget');
  assert.equal(f1.targetType, 'tributary');
  assert.equal(f1.targetId, 'trib-forget-1');
  assert.equal(f1.alreadyDeleted, false);
  assert.equal(f1.ledgerEntry.seq, 1);

  // Idempotent opId retry
  const f2 = await forgetMemory({
    root,
    store,
    id: 'trib-forget-1',
    opId: 'op-forget-addr-1',
    nowMs: nowMs + 1000,
  });
  assert.equal(f2.ok, true);
  assert.equal(f2.alreadyDeleted, true);
  assert.equal(f2.ledgerEntry.seq, 1);

  // Store record synced to damped
  const stored = await store.getTributary('trib-forget-1');
  assert.equal(stored.flow_state, 'damped');

  // recallTributaries & composeRiver have zero leakage
  const recallRes = await recallTributaries({
    root,
    conversation,
    query: '还记得梧桐巷旧院吗',
    nowMs: nowMs + 2000,
  });
  assert.equal(recallRes.items.length, 0);

  const composed = await composeRiver({
    conversation,
    isOwner: true,
    text: '还记得以前的老住址吗',
    nowMs: nowMs + 3000,
    dataDir: root,
    personaDir: root,
    riverRoot: root,
    probe: true,
    modeConfig: { parsed: { mode: 'active', semantic: 'off', rerank: 'off', coldArchive: 'off' } },
  });
  assert.equal(composed.prompt.includes('梧桐巷旧院'), false);
  assert.equal(composed.prompt.includes('老小区门牌信息'), false);
  assert.equal(composed.river.items.length, 0);

  // quietMemory & restoreMemory refuse deleted memory fail-closed
  const qDenied = await quietMemory({ root, store, id: 'trib-forget-1', nowMs: nowMs + 4000 });
  assert.equal(qDenied.ok, false);
  assert.equal(qDenied.errorCode, BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER);

  const rDenied = await restoreMemory({ root, store, id: 'trib-forget-1', nowMs: nowMs + 5000 });
  assert.equal(rDenied.ok, false);
  assert.equal(rDenied.errorCode, BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER);
});

test('forgetMemory supports messageId and factKey targets and blocks restore of sibling with deleted fact_key', async (t) => {
  const root = await tempRoot(t);
  const store = createRiverStore({ root });
  const conversation = 'desktop:main';
  const nowMs = Date.UTC(2026, 11, 6, 12, 0, 0);

  await store.upsertTributary({
    id: 'trib-fact-child',
    conversation,
    tags: ['饮食'],
    summary: '不吃香菜的习惯',
    quote: '点单千万别放香菜',
    fact_key: 'Diet: No Cilantro',
    occurred_at: nowMs - 3_600_000,
    importance: 4,
    emotion_peak: 0.7,
    flow_state: 'active',
  });
  await store.upsertTributary({
    id: 'trib-msg-child',
    conversation,
    tags: ['电影'],
    summary: '聊过周末看科幻片',
    quote: '周末去看那部新科幻片',
    source_message_id: 'in-msg-88',
    occurred_at: nowMs - 1_800_000,
    importance: 4,
    emotion_peak: 0.7,
    flow_state: 'active',
  });

  const fFact = await forgetMemory({
    root,
    store,
    conversation,
    factKey: '  Diet:  No  Cilantro ',
    nowMs,
  });
  assert.equal(fFact.ok, true);
  assert.equal(fFact.targetType, 'fact');
  assert.equal((await store.getTributary('trib-fact-child')).flow_state, 'damped');

  const restoreFactDenied = await restoreMemory({
    root,
    store,
    id: 'trib-fact-child',
    nowMs: nowMs + 1000,
  });
  assert.equal(restoreFactDenied.ok, false);
  assert.equal(restoreFactDenied.errorCode, BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER);

  const fMsg = await forgetMemory({
    root,
    store,
    conversation,
    messageId: 'msg-88',
    nowMs: nowMs + 2000,
  });
  assert.equal(fMsg.ok, true);
  assert.equal(fMsg.targetType, 'message');
  assert.equal((await store.getTributary('trib-msg-child')).flow_state, 'damped');
});

test('forgetMemory, quietMemory, and restoreMemory reject cross-conversation bypass and always check existing.conversation', async (t) => {
  const root = await tempRoot(t);
  const store = createRiverStore({ root });
  const convA = 'private:alice';
  const convB = 'private:bob';
  const nowMs = Date.UTC(2026, 11, 6, 13, 0, 0);

  await store.upsertTributary({
    id: 'trib-cross-1',
    conversation: convA,
    tags: ['咖啡'],
    summary: 'Alice 只喝手冲耶加雪菲',
    quote: '只喝手冲耶加雪菲',
    occurred_at: nowMs - 3_600_000,
    importance: 4,
    emotion_peak: 0.75,
    flow_state: 'active',
  });

  // 1. Cross-conversation forgetMemory must fail with CONVERSATION_MISMATCH
  const badForget = await forgetMemory({
    root,
    store,
    id: 'trib-cross-1',
    conversation: convB,
    reason: 'cross-conv attempt',
    nowMs,
  });
  assert.equal(badForget.ok, false);
  assert.equal(badForget.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);
  assert.equal((await store.getTributary('trib-cross-1')).flow_state, 'active');
  assert.equal((await verifyDeletionLedger({ root, readOnly: true })).count, 0);

  // 2. Cross-conversation quietMemory must fail with CONVERSATION_MISMATCH
  const badQuiet = await quietMemory({
    root,
    store,
    id: 'trib-cross-1',
    conversation: convB,
    nowMs: nowMs + 1000,
  });
  assert.equal(badQuiet.ok, false);
  assert.equal(badQuiet.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);
  assert.equal((await store.getTributary('trib-cross-1')).flow_state, 'active');

  // Quiet properly under convA, then try cross-conversation restoreMemory
  const okQuiet = await quietMemory({ root, store, id: 'trib-cross-1', conversation: convA, nowMs: nowMs + 2000 });
  assert.equal(okQuiet.ok, true);

  // 3. Cross-conversation restoreMemory must fail with CONVERSATION_MISMATCH
  const badRestore = await restoreMemory({
    root,
    store,
    id: 'trib-cross-1',
    conversation: convB,
    nowMs: nowMs + 3000,
  });
  assert.equal(badRestore.ok, false);
  assert.equal(badRestore.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);
  assert.equal((await store.getTributary('trib-cross-1')).flow_state, 'damped');

  // Hard-delete under convA, then verify cross-conv restore/quiet cannot bypass deletion ledger
  const okForget = await forgetMemory({ root, store, id: 'trib-cross-1', conversation: convA, nowMs: nowMs + 4000 });
  assert.equal(okForget.ok, true);

  const bypassRestore = await restoreMemory({
    root,
    store,
    id: 'trib-cross-1',
    conversation: convB,
    nowMs: nowMs + 5000,
  });
  assert.equal(bypassRestore.ok, false);
  assert.equal(bypassRestore.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);

  const bypassQuiet = await quietMemory({
    root,
    store,
    id: 'trib-cross-1',
    conversation: convB,
    nowMs: nowMs + 5500,
  });
  assert.equal(bypassQuiet.ok, false);
  assert.equal(bypassQuiet.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);

  // Without explicit conversation, restoreMemory still checks existing.conversation (convA) and returns DELETED_IN_LEDGER
  const implicitRestore = await restoreMemory({
    root,
    store,
    id: 'trib-cross-1',
    nowMs: nowMs + 6000,
  });
  assert.equal(implicitRestore.ok, false);
  assert.equal(implicitRestore.errorCode, BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER);
});
