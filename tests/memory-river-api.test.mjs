import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as mainApi from '../src/index.mjs';
import * as bridgeApi from '../src/river-bridge.mjs';

const {
  BOUNDARY_ERROR_CODES,
  composeRiver,
  createMemoryRiver,
  ensureRiverInitialized,
  forgetMemory,
  getRiverMode,
  quietMemory,
  readRiverModeConfig,
  restoreMemory,
  runRiverPostTurn,
} = mainApi;

async function tempRoot(t, prefix = 'memory-river-api-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('createMemoryRiver supports full 4-op cycle (write -> recall -> update -> delete) and batch write guards', async (t) => {
  const root = await tempRoot(t);
  const conversation = 'desktop:api-test';
  const nowMs = Date.UTC(2026, 11, 6, 14, 0, 0);
  const river = createMemoryRiver({ root, conversation });

  // 1. Single write
  const w1 = await river.write({
    id: 'trib-matcha',
    tags: ['抹茶', '饮品'],
    summary: '喜欢喝无糖热宇治抹茶拿铁',
    quote: '冬天最喜欢无糖热宇治抹茶拿铁',
    fact_key: 'drink:matcha',
    importance: 4,
    emotion_peak: 0.8,
  }, { nowMs });
  assert.equal(w1.ok, true);
  assert.equal(w1.tributary.id, 'trib-matcha');

  // 2. Recall
  const r1 = await river.recall('冬天喜欢喝什么宇治抹茶拿铁', { nowMs: nowMs + 1000 });
  assert.deepEqual(r1.items.map((x) => x.id), ['trib-matcha']);
  assert.equal(r1.diagnostics.degraded, false);

  // 3. Update (fields + quiet + restore)
  const uPatch = await river.update('trib-matcha', {
    summary: '冬天喜欢喝无糖热宇治抹茶拿铁加燕麦奶',
    importance: 5,
    nowMs: nowMs + 2000,
  });
  assert.equal(uPatch.ok, true);
  assert.equal(uPatch.tributary.importance, 5);
  assert.match(uPatch.tributary.summary, /燕麦奶/);

  const uQuiet = await river.update('trib-matcha', { action: 'quiet', reason: '暂时静默', nowMs: nowMs + 3000 });
  assert.equal(uQuiet.ok, true);
  assert.equal(uQuiet.tributary.flow_state, 'damped');

  const uRestore = await river.update('trib-matcha', { action: 'restore', reason: '恢复偏好', nowMs: nowMs + 4000 });
  assert.equal(uRestore.ok, true);
  assert.equal(uRestore.tributary.flow_state, 'active');

  // 4. Delete
  const d1 = await river.delete('trib-matcha', { reason: '用户请求遗忘', nowMs: nowMs + 5000 });
  assert.equal(d1.ok, true);
  assert.equal(d1.ledgerEntry.seq, 1);

  const rAfter = await river.recall('冬天喜欢喝什么宇治抹茶拿铁', { nowMs: nowMs + 6000 });
  assert.equal(rAfter.items.length, 0);

  // Anti-resurrection on write & update/restore
  const wDenied = await river.write({
    id: 'trib-matcha',
    tags: ['抹茶'],
    summary: '尝试复活抹茶偏好',
    quote: '再来一杯抹茶',
  }, { nowMs: nowMs + 7000 });
  assert.equal(wDenied.ok, false);
  assert.equal(wDenied.errorCode, BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER);

  const dFact = await river.delete({ factKey: 'drink:matcha', reason: '彻底删除抹茶事实', nowMs: nowMs + 7500 });
  assert.equal(dFact.ok, true);
  assert.equal(dFact.targetType, 'fact');

  const wFactDenied = await river.write([
    {
      id: 'trib-matcha-clone',
      tags: ['抹茶'],
      summary: '同 fact_key 不允许复活',
      quote: '同事实克隆',
      fact_key: 'drink:matcha',
    },
    {
      id: 'trib-piano',
      tags: ['钢琴', '练习'],
      summary: '每晚睡前练二十分钟钢琴曲',
      quote: '每晚睡前练二十分钟钢琴曲',
      importance: 4,
      emotion_peak: 0.75,
    },
  ], { nowMs: nowMs + 8000 });
  assert.equal(wFactDenied.ok, false);
  assert.equal(wFactDenied.written.map((x) => x.id).join(','), 'trib-piano');
  assert.equal(wFactDenied.rejected.length, 1);
  assert.equal(wFactDenied.rejected[0].errorCode, BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER);

  const uDenied = await river.update('trib-matcha', { summary: '篡改已删支流', nowMs: nowMs + 9000 });
  assert.equal(uDenied.ok, false);
  assert.equal(uDenied.errorCode, BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER);
});

test('createMemoryRiver supports merge via update and cold-archive recall', async (t) => {
  const root = await tempRoot(t);
  const conversation = 'desktop:merge-cold';
  const nowMs = Date.UTC(2026, 11, 6, 15, 0, 0);
  const river = createMemoryRiver({ root, conversation });

  await river.write([
    {
      id: 'trib-a',
      tags: ['读书'],
      summary: '本周读完第一本小说',
      quote: '读完第一本小说了',
      importance: 3,
      emotion_peak: 0.6,
    },
    {
      id: 'trib-b',
      tags: ['读书'],
      summary: '本周读完两本推理小说并写书评',
      quote: '读完两本推理小说并写书评',
      importance: 4,
      emotion_peak: 0.8,
    },
  ], { nowMs });

  const merged = await river.update('trib-a', {
    action: 'merge',
    targetId: 'trib-b',
    reason: '合并为完整读书记录',
    nowMs: nowMs + 1000,
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.tributary.flow_state, 'merged');
  assert.equal(merged.tributary.merged_into, 'trib-b');

  // Cold archive recall via river.recall
  await writeFile(join(root, 'cold-archive.jsonl'), [
    JSON.stringify({ id: 'cold-deleted', conversation, text: '删掉的旧旅行记忆', occurred_date: '2026-01-01' }),
    JSON.stringify({ id: 'cold-keep', conversation, text: '保留的海边日落旅行记忆', occurred_date: '2026-01-02' }),
  ].join('\n') + '\n', 'utf8');
  await writeFile(join(root, 'cold-archive-vectors.json'), JSON.stringify({
    dims: 3,
    items: {
      'cold-deleted': { vector: [1, 0, 0] },
      'cold-keep': { vector: [0.95, 0.31, 0] },
    },
  }), 'utf8');

  await river.delete({ id: 'cold-deleted', nowMs: nowMs + 2000 });

  const coldRecall = await river.recall('海边日落旅行', {
    nowMs: nowMs + 3000,
    coldArchive: {
      mode: 'active',
      preCos: 0.5,
      rerankThreshold: 0.3,
      embedFn: async () => [1, 0, 0],
      baseUrl: 'https://rerank.example.test/v1/rerank',
      apiKey: 'rerank-test',
      fetchFn: async (_url, req) => {
        const docs = JSON.parse(req.body).documents;
        return Response.json({
          results: docs.map((_, index) => ({ index, relevance_score: 0.9 })),
        });
      },
    },
  });
  assert.equal(coldRecall.items.length, 0);
  assert.deepEqual(coldRecall.coldItems.map((x) => x.id), ['cold-keep']);
});

test('src/index.mjs preserves 100% backward compatibility with v0.2.2 river-bridge exports', async (t) => {
  for (const key of Object.keys(bridgeApi)) {
    assert.equal(mainApi[key], bridgeApi[key], `Missing or mismatched bridge export: ${key}`);
  }
  assert.equal(typeof createMemoryRiver, 'function');
  assert.equal(typeof forgetMemory, 'function');
  assert.equal(typeof quietMemory, 'function');
  assert.equal(typeof restoreMemory, 'function');
  assert.equal(typeof composeRiver, 'function');
  assert.equal(typeof getRiverMode, 'function');
  assert.equal(typeof readRiverModeConfig, 'function');
  assert.equal(typeof runRiverPostTurn, 'function');
  assert.equal(typeof ensureRiverInitialized, 'function');

  const root = await tempRoot(t);
  await writeFile(join(root, 'MAIN-RIVER.md'), '# Main');
  assert.equal(getRiverMode({ env: { RIVER_MODE: 'active' } }), 'active');
  const composed = await composeRiver({
    conversation: 'private:compat',
    text: '你好',
    dataDir: root,
    personaDir: root,
    riverRoot: root,
    probe: true,
    modeConfig: { parsed: { mode: 'active', semantic: 'off', rerank: 'off', coldArchive: 'off' } },
  });
  assert.match(composed.prompt, /# Main/);
});

test('river.update enforces conversation isolation, defaultConversation fallback, and immutable occurred_at', async (t) => {
  const root = await tempRoot(t);
  const nowMs = Date.UTC(2026, 11, 6, 16, 0, 0);
  const riverA = createMemoryRiver({ root, conversation: 'private:alice' });
  const riverB = createMemoryRiver({ root, conversation: 'private:bob' });

  const w = await riverA.write({
    id: 'trib-alice-1',
    tags: ['阅读'],
    summary: '睡前习惯看半小时科幻小说',
    quote: '睡前看半小时科幻小说',
    occurred_at: nowMs - 10_000,
    importance: 4,
    emotion_peak: 0.7,
  }, { nowMs });
  assert.equal(w.ok, true);

  // Cross-conversation update via another instance (defaultConversation fallback) or explicit conversation override
  const badPatch = await riverB.update('trib-alice-1', { summary: 'Bob篡改' });
  assert.equal(badPatch.ok, false);
  assert.equal(badPatch.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);

  const badExplicit = await riverA.update({ id: 'trib-alice-1', conversation: 'private:bob' }, { summary: '显式跨会话篡改' });
  assert.equal(badExplicit.ok, false);
  assert.equal(badExplicit.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);

  const badQuiet = await riverB.update('trib-alice-1', { action: 'quiet' });
  assert.equal(badQuiet.ok, false);
  assert.equal(badQuiet.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);

  const badMerge = await riverB.update('trib-alice-1', { action: 'merge', targetId: 'trib-other', reason: 'cross merge' });
  assert.equal(badMerge.ok, false);
  assert.equal(badMerge.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);

  // Changing occurred_at must fail explicitly
  const badOccurredAt = await riverA.update('trib-alice-1', { occurred_at: nowMs + 999999 });
  assert.equal(badOccurredAt.ok, false);
  assert.equal(badOccurredAt.errorCode, BOUNDARY_ERROR_CODES.INVALID_INPUT);
  assert.match(badOccurredAt.error, /occurred_at/);
  assert.equal((await riverA.store.getTributary('trib-alice-1')).occurred_at, nowMs - 10_000);

  // Passing the identical occurred_at is allowed
  const sameOccurredAt = await riverA.update('trib-alice-1', {
    occurred_at: nowMs - 10_000,
    summary: '睡前习惯看半小时硬科幻小说',
    nowMs: nowMs + 1000,
  });
  assert.equal(sameOccurredAt.ok, true);
  assert.match(sameOccurredAt.tributary.summary, /硬科幻/);

  // defaultConversation fallback catches missing-from-store deleted tributary as DELETED_IN_LEDGER
  await riverA.delete({ id: 'trib-purged-1', nowMs: nowMs + 2000 });
  const updatePurged = await riverA.update('trib-purged-1', { summary: '尝试更新已彻底移除的支流' });
  assert.equal(updatePurged.ok, false);
  assert.equal(updatePurged.errorCode, BOUNDARY_ERROR_CODES.DELETED_IN_LEDGER);
});

test('river.write returns structured CONVERSATION_MISMATCH on cross-conversation ID overwrite (single and batch)', async (t) => {
  const root = await tempRoot(t);
  const nowMs = Date.UTC(2026, 11, 6, 17, 0, 0);
  const riverA = createMemoryRiver({ root, conversation: 'private:alice' });
  const riverB = createMemoryRiver({ root, conversation: 'private:bob' });

  const created = await riverA.write({
    id: 'trib-shared-id',
    tags: ['笔记'],
    summary: 'Alice 的原始记录',
    quote: 'Alice 的原始记录',
    importance: 4,
    emotion_peak: 0.7,
  }, { nowMs });
  assert.equal(created.ok, true);

  // Single write cross-conversation overwrite returns structured CONVERSATION_MISMATCH (no thrown Error)
  const singleConflict = await riverB.write({
    id: 'trib-shared-id',
    tags: ['笔记'],
    summary: 'Bob 尝试跨会话覆写',
    quote: 'Bob 尝试跨会话覆写',
  }, { nowMs: nowMs + 1000 });
  assert.equal(singleConflict.ok, false);
  assert.equal(singleConflict.action, 'write');
  assert.equal(singleConflict.id, 'trib-shared-id');
  assert.equal(singleConflict.errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);
  assert.match(singleConflict.error, /private:alice/);
  assert.equal((await riverA.store.getTributary('trib-shared-id')).summary, 'Alice 的原始记录');

  // Batch write rejects conflicting ID with CONVERSATION_MISMATCH while persisting valid siblings
  const batchRes = await riverB.write([
    {
      id: 'trib-shared-id',
      tags: ['笔记'],
      summary: 'Bob 批量跨会话覆写',
      quote: 'Bob 批量跨会话覆写',
    },
    {
      id: 'trib-bob-only',
      tags: ['音乐'],
      summary: 'Bob 自己的有效记录',
      quote: 'Bob 自己的有效记录',
    },
  ], { nowMs: nowMs + 2000 });
  assert.equal(batchRes.ok, false);
  assert.deepEqual(batchRes.written.map((row) => row.id), ['trib-bob-only']);
  assert.equal(batchRes.rejected.length, 1);
  assert.equal(batchRes.rejected[0].id, 'trib-shared-id');
  assert.equal(batchRes.rejected[0].errorCode, BOUNDARY_ERROR_CODES.CONVERSATION_MISMATCH);
  assert.equal((await riverA.store.getTributary('trib-shared-id')).summary, 'Alice 的原始记录');
});
