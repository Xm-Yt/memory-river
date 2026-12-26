import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { composeRiver } from '../src/river-bridge.mjs';
import { recallColdArchive } from '../src/river-cold-archive.mjs';
import {
  appendDeletion,
  canonicalDeletionPayload,
  computeDeletionEntryHash,
  DELETION_ERROR_CODES,
  GENESIS_HASH,
  isDeleted,
  isMessageDeleted,
  isTributaryDeleted,
  loadDeletionIndex,
  resolveDeletionPaths,
  verifyDeletionLedger,
} from '../src/river-deletions.mjs';
import { ingestRiverDay } from '../src/river-ingest.mjs';
import { recallTributaries } from '../src/river-recall.mjs';
import { createRiverStore } from '../src/river-store.mjs';

async function tempRoot(t, prefix = 'memory-river-deletions-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test('resolveDeletionPaths supports root override and RIVER_ROOT without creating empty dirs', async (t) => {
  const root = await tempRoot(t);
  const paths = resolveDeletionPaths({ root });
  assert.equal(paths.root, resolve(root));
  assert.equal(paths.governanceDir, join(resolve(root), 'memory-governance'));
  assert.equal(paths.ledgerPath, join(resolve(root), 'memory-governance', 'river-deletions.jsonl'));
  assert.equal(paths.checkpointPath, join(resolve(root), 'memory-governance', 'river-deletions.checkpoint.json'));

  const prevEnv = process.env.RIVER_ROOT;
  process.env.RIVER_ROOT = root;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.RIVER_ROOT;
    else process.env.RIVER_ROOT = prevEnv;
  });
  assert.deepEqual(resolveDeletionPaths(), paths);

  const verified = await verifyDeletionLedger();
  assert.equal(verified.ok, true);
  assert.equal(verified.exists, false);
  assert.equal(verified.last_seq, 0);
  assert.equal(verified.last_hash, GENESIS_HASH);
  assert.equal(verified.count, 0);
  assert.equal(existsSync(paths.governanceDir), false);

  const index = await loadDeletionIndex();
  assert.equal(index.count, 0);
  assert.equal(existsSync(paths.governanceDir), false);
});

test('appendDeletion builds valid SHA-256 hash chain across tributary, message, and fact', async (t) => {
  const root = await tempRoot(t);
  const paths = resolveDeletionPaths({ root });

  const e1 = await appendDeletion({
    root,
    op_id: 'op-1',
    conversation: 'desktop:main',
    target_type: 'tributary',
    target_id: 'trib-alpha',
    fingerprint: 'fp-alpha',
    deleted_at: '2026-12-06T01:00:00.000Z',
  });
  const e2 = await appendDeletion({
    op_id: 'op-2',
    conversation: 'desktop:main',
    target_type: 'message',
    target_id: 'in-msg-99',
    fingerprint: null,
    deleted_at: '2026-12-06T01:05:00.000Z',
  }, { root });
  const e3 = await appendDeletion({
    root,
    op_id: 'op-3',
    conversation: 'desktop:main',
    target_type: 'fact',
    target_id: '  User   prefers   green tea  ',
    fingerprint: 'fp-fact-tea',
    deleted_at: 1796518800000,
  });

  const c1 = JSON.stringify([1, 'op-1', 'desktop:main', 'tributary', 'trib-alpha', 'fp-alpha', '2026-12-06T01:00:00.000Z', GENESIS_HASH]);
  const h1 = sha256Hex(c1);
  assert.equal(canonicalDeletionPayload(e1), c1);
  assert.equal(computeDeletionEntryHash(e1), h1);
  assert.equal(e1.seq, 1);
  assert.equal(e1.prev_hash, GENESIS_HASH);
  assert.equal(e1.entry_hash, h1);

  assert.equal(e2.seq, 2);
  assert.equal(e2.prev_hash, h1);
  assert.equal(e2.entry_hash, computeDeletionEntryHash(e2));

  assert.equal(e3.seq, 3);
  assert.equal(e3.target_id, 'User prefers green tea');
  assert.equal(e3.prev_hash, e2.entry_hash);
  assert.equal(e3.entry_hash, computeDeletionEntryHash(e3));

  const cp = JSON.parse(await readFile(paths.checkpointPath, 'utf8'));
  assert.equal(cp.last_seq, 3);
  assert.equal(cp.last_hash, e3.entry_hash);

  const verified = await verifyDeletionLedger({ root });
  assert.equal(verified.ok, true);
  assert.equal(verified.exists, true);
  assert.equal(verified.last_seq, 3);
  assert.equal(verified.last_hash, e3.entry_hash);
  assert.equal(verified.rolledForward, false);

  await assert.rejects(
    () => appendDeletion({ root, op_id: 'op-bad', conversation: 'desktop:main', target_type: 'unknown', target_id: 'x' }),
    (err) => err?.code === DELETION_ERROR_CODES.INVALID_INPUT,
  );
});

test('appendDeletion enforces idempotent op_id without duplicating entries', async (t) => {
  const root = await tempRoot(t);
  const paths = resolveDeletionPaths({ root });

  const first = await appendDeletion({
    root,
    op_id: 'op-idem-1',
    conversation: 'desktop:main',
    target_type: 'tributary',
    target_id: 'trib-1',
    fingerprint: 'fp-1',
    deleted_at: '2026-12-06T02:00:00.000Z',
  });
  const retry = await appendDeletion({
    root,
    op_id: 'op-idem-1',
    conversation: 'desktop:main',
    target_type: 'tributary',
    target_id: 'trib-1',
    fingerprint: 'fp-1',
    deleted_at: '2026-12-06T03:00:00.000Z',
  });
  assert.deepEqual(retry, first);

  const second = await appendDeletion({
    root,
    op_id: 'op-idem-2',
    conversation: 'desktop:main',
    target_type: 'message',
    target_id: 'msg-2',
  });
  assert.equal(second.seq, 2);

  const retryAfter = await appendDeletion({
    root,
    op_id: 'op-idem-1',
    conversation: 'desktop:main',
    target_type: 'tributary',
    target_id: 'trib-1',
    fingerprint: 'fp-1',
  });
  assert.deepEqual(retryAfter, first);

  // Conflicting op_id with mismatched conversation, target_type, target_id, or fingerprint must throw OP_ID_CONFLICT
  for (const conflicting of [
    { conversation: 'private:other', target_type: 'tributary', target_id: 'trib-1', fingerprint: 'fp-1' },
    { conversation: 'desktop:main', target_type: 'message', target_id: 'trib-1', fingerprint: 'fp-1' },
    { conversation: 'desktop:main', target_type: 'tributary', target_id: 'trib-2', fingerprint: 'fp-1' },
    { conversation: 'desktop:main', target_type: 'tributary', target_id: 'trib-1', fingerprint: 'fp-2' },
    { conversation: 'desktop:main', target_type: 'tributary', target_id: 'trib-1', fingerprint: null },
  ]) {
    await assert.rejects(
      () => appendDeletion({ root, op_id: 'op-idem-1', ...conflicting }),
      (err) => err?.code === DELETION_ERROR_CODES.OP_ID_CONFLICT && err?.code === 'OP_ID_CONFLICT',
    );
  }

  const lines = (await readFile(paths.ledgerPath, 'utf8')).trimEnd().split('\n');
  assert.equal(lines.length, 2);
});

test('verifyDeletionLedger fails closed on tampering, incomplete tail, rollback, and missing checkpoint', async (t) => {
  // 1. Payload tampering -> HASH_MISMATCH
  {
    const root = await tempRoot(t);
    const paths = resolveDeletionPaths({ root });
    await appendDeletion({ root, op_id: 'op-1', conversation: 'c1', target_type: 'tributary', target_id: 't1' });
    const row = JSON.parse((await readFile(paths.ledgerPath, 'utf8')).trim());
    row.target_id = 'tampered-id';
    await writeFile(paths.ledgerPath, `${JSON.stringify(row)}\n`, 'utf8');
    await assert.rejects(
      () => verifyDeletionLedger({ root }),
      (err) => err?.code === DELETION_ERROR_CODES.HASH_MISMATCH && err.failClosed === true,
    );
  }

  // 2. Broken prev_hash -> HASH_CHAIN_BROKEN
  {
    const root = await tempRoot(t);
    const paths = resolveDeletionPaths({ root });
    await appendDeletion({ root, op_id: 'op-1', conversation: 'c1', target_type: 'tributary', target_id: 't1' });
    await appendDeletion({ root, op_id: 'op-2', conversation: 'c1', target_type: 'tributary', target_id: 't2' });
    const lines = (await readFile(paths.ledgerPath, 'utf8')).trimEnd().split('\n').map((l) => JSON.parse(l));
    lines[1].prev_hash = 'f'.repeat(64);
    lines[1].entry_hash = computeDeletionEntryHash(lines[1]);
    await writeFile(paths.ledgerPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    await assert.rejects(
      () => verifyDeletionLedger({ root }),
      (err) => err?.code === DELETION_ERROR_CODES.HASH_CHAIN_BROKEN,
    );
  }

  // 3. Incomplete tail (missing newline) -> INCOMPLETE_TAIL
  {
    const root = await tempRoot(t);
    const paths = resolveDeletionPaths({ root });
    await appendDeletion({ root, op_id: 'op-1', conversation: 'c1', target_type: 'tributary', target_id: 't1' });
    const raw = await readFile(paths.ledgerPath, 'utf8');
    await writeFile(paths.ledgerPath, raw.slice(0, -1), 'utf8');
    await assert.rejects(
      () => verifyDeletionLedger({ root }),
      (err) => err?.code === DELETION_ERROR_CODES.INCOMPLETE_TAIL,
    );
  }

  // 4. Ledger rollback -> LEDGER_ROLLBACK
  {
    const root = await tempRoot(t);
    const paths = resolveDeletionPaths({ root });
    await appendDeletion({ root, op_id: 'op-1', conversation: 'c1', target_type: 'tributary', target_id: 't1' });
    await appendDeletion({ root, op_id: 'op-2', conversation: 'c1', target_type: 'tributary', target_id: 't2' });
    const firstLine = (await readFile(paths.ledgerPath, 'utf8')).split('\n')[0];
    await writeFile(paths.ledgerPath, `${firstLine}\n`, 'utf8');
    await assert.rejects(
      () => verifyDeletionLedger({ root }),
      (err) => err?.code === DELETION_ERROR_CODES.LEDGER_ROLLBACK,
    );
  }

  // 5. Missing checkpoint when last_seq > 1 -> CHECKPOINT_MISSING
  {
    const root = await tempRoot(t);
    const paths = resolveDeletionPaths({ root });
    await appendDeletion({ root, op_id: 'op-1', conversation: 'c1', target_type: 'tributary', target_id: 't1' });
    await appendDeletion({ root, op_id: 'op-2', conversation: 'c1', target_type: 'tributary', target_id: 't2' });
    await unlink(paths.checkpointPath);
    await assert.rejects(
      () => verifyDeletionLedger({ root }),
      (err) => err?.code === DELETION_ERROR_CODES.CHECKPOINT_MISSING,
    );
  }
});

test('verifyDeletionLedger rolls forward checkpoint within +1 crash window while respecting readOnly', async (t) => {
  // Case A: seq=1 persisted, checkpoint missing
  {
    const root = await tempRoot(t);
    const paths = resolveDeletionPaths({ root });
    const e1 = await appendDeletion({ root, op_id: 'op-1', conversation: 'c1', target_type: 'tributary', target_id: 't1' });
    await unlink(paths.checkpointPath);

    const ro = await verifyDeletionLedger({ root, readOnly: true });
    assert.equal(ro.ok, true);
    assert.equal(ro.last_seq, 1);
    assert.equal(ro.rolledForward, false);
    assert.equal(existsSync(paths.checkpointPath), false);

    const rw = await verifyDeletionLedger({ root });
    assert.equal(rw.ok, true);
    assert.equal(rw.last_seq, 1);
    assert.equal(rw.rolledForward, true);
    assert.equal(rw.checkpoint.last_seq, 1);
    assert.equal(rw.checkpoint.last_hash, e1.entry_hash);
    assert.equal(existsSync(paths.checkpointPath), true);
  }

  // Case B: seq=2 persisted, checkpoint still at seq=1
  {
    const root = await tempRoot(t);
    const paths = resolveDeletionPaths({ root });
    const e1 = await appendDeletion({ root, op_id: 'op-1', conversation: 'c1', target_type: 'tributary', target_id: 't1' });
    const cp1 = await readFile(paths.checkpointPath, 'utf8');
    const e2 = await appendDeletion({ root, op_id: 'op-2', conversation: 'c1', target_type: 'tributary', target_id: 't2' });
    await writeFile(paths.checkpointPath, cp1, 'utf8');

    const ro = await verifyDeletionLedger({ root, readOnly: true });
    assert.equal(ro.last_seq, 2);
    assert.equal(ro.rolledForward, false);
    assert.equal(JSON.parse(await readFile(paths.checkpointPath, 'utf8')).last_seq, 1);

    const rw = await verifyDeletionLedger({ root });
    assert.equal(rw.last_seq, 2);
    assert.equal(rw.rolledForward, true);
    assert.equal(rw.checkpoint.last_seq, 2);
    assert.equal(rw.checkpoint.last_hash, e2.entry_hash);
    assert.equal(rw.previousCheckpoint.last_hash, e1.entry_hash);
  }
});

test('index queries scope by conversation and match tributary, message aliases, factKey, and fingerprint', async (t) => {
  const root = await tempRoot(t);
  await appendDeletion({
    root,
    op_id: 'op-trib',
    conversation: 'desktop:main',
    target_type: 'tributary',
    target_id: 'trib-deleted',
    fingerprint: 'fp-shared',
  });
  await appendDeletion({
    root,
    op_id: 'op-msg',
    conversation: 'desktop:main',
    target_type: 'message',
    target_id: 'in-msg-42',
  });
  await appendDeletion({
    root,
    op_id: 'op-fact',
    conversation: 'desktop:main',
    target_type: 'fact',
    target_id: 'Favorite Drink: Matcha',
  });

  const index = await loadDeletionIndex({ root });
  assert.equal(isDeleted(index, { conversation: 'desktop:main', target_type: 'tributary', target_id: 'trib-deleted' }), true);
  assert.equal(isDeleted(index, { conversation: 'private:other', target_type: 'tributary', target_id: 'trib-deleted' }), false);
  assert.equal(isDeleted(index, { conversation: 'desktop:main', factKey: '  favorite   drink: matcha  ' }), false);
  assert.equal(isDeleted(index, { conversation: 'desktop:main', factKey: '  Favorite   Drink:  Matcha  ' }), true);
  assert.equal(await isDeleted({ conversation: 'desktop:main', fingerprint: 'fp-shared' }, { root }), true);

  assert.equal(isMessageDeleted(index, { conversation: 'desktop:main', messageId: 'msg-42' }), true);
  assert.equal(isMessageDeleted(index, { conversation: 'desktop:main', messageId: 'in-msg-42' }), true);
  assert.equal(isMessageDeleted(index, { conversation: 'desktop:main', messageId: 'msg-43' }), false);

  assert.equal(isTributaryDeleted(index, {
    id: 'trib-any',
    conversation: 'desktop:main',
    fact_key: 'Favorite   Drink: Matcha',
  }), true);
  assert.equal(isTributaryDeleted(index, {
    id: 'trib-any',
    conversation: 'desktop:main',
    source_message_id: 'msg-42',
  }), true);
});

test('recallTributaries excludes deleted items and fails closed on corrupt ledger', async (t) => {
  const root = await tempRoot(t);
  const store = createRiverStore({ root });
  const nowMs = Date.UTC(2026, 11, 6, 10, 0, 0);
  const conversation = 'desktop:main';

  await store.upsertTributary({
    id: 'trib-secret',
    conversation,
    tags: ['密码'],
    summary: '秘密暗号是红茶拿铁',
    quote: '秘密暗号是红茶拿铁',
    occurred_at: nowMs - 3_600_000,
    importance: 5,
    emotion_peak: 0.9,
    flow_state: 'active',
  });
  await store.upsertTributary({
    id: 'trib-keep',
    conversation,
    tags: ['红茶'],
    summary: '今天下午想去买红茶拿铁',
    quote: '今天下午想去买红茶拿铁',
    occurred_at: nowMs - 1_800_000,
    importance: 4,
    emotion_peak: 0.8,
    flow_state: 'active',
  });
  await store.upsertTributary({
    id: 'trib-by-fact',
    conversation,
    tags: ['咖啡'],
    summary: '上次说好不喝拿铁了',
    quote: '上次说好不喝拿铁了',
    fact_key: 'no-latte-rule',
    occurred_at: nowMs - 1_200_000,
    importance: 4,
    emotion_peak: 0.8,
    flow_state: 'active',
  });

  await appendDeletion({
    root,
    op_id: 'del-secret',
    conversation,
    target_type: 'tributary',
    target_id: 'trib-secret',
  });
  await appendDeletion({
    root,
    op_id: 'del-fact',
    conversation,
    target_type: 'fact',
    target_id: 'no-latte-rule',
  });

  const res = await recallTributaries({
    root,
    conversation,
    query: '还记得红茶拿铁和咖啡的事吗',
    nowMs,
  });
  assert.deepEqual(res.items.map((x) => x.id), ['trib-keep']);
  assert.equal(res.blocked.filter((b) => b.reason === '已被删除账本排除').length, 2);

  // Corrupt ledger -> fail-closed (0 items leaked)
  const paths = resolveDeletionPaths({ root });
  await writeFile(paths.ledgerPath, '{"corrupt":true}\n', 'utf8');
  const failRes = await recallTributaries({
    root,
    conversation,
    query: '还记得红茶拿铁吗',
    nowMs,
  });
  assert.equal(failRes.items.length, 0);
  assert.equal(failRes.degraded, true);
  assert.equal(failRes.skippedReason, 'deletion_ledger_unavailable');
});

test('recallColdArchive excludes deleted cold records before embedding and rerank', async (t) => {
  const root = await tempRoot(t);
  const conversation = 'desktop:main';

  await writeFile(join(root, 'cold-archive.jsonl'), [
    JSON.stringify({ id: 'cold-deleted', conversation, text: '删除掉的旧日记忆片段', occurred_date: '2026-01-01' }),
    JSON.stringify({ id: 'cold-kept', conversation, text: '保留下来的旧日花园记忆', occurred_date: '2026-01-02' }),
  ].join('\n') + '\n', 'utf8');

  await writeFile(join(root, 'cold-archive-vectors.json'), JSON.stringify({
    dims: 3,
    items: {
      'cold-deleted': { vector: [1, 0, 0] },
      'cold-kept': { vector: [0.95, 0.31, 0] },
    },
  }), 'utf8');

  await appendDeletion({
    root,
    op_id: 'del-cold-1',
    conversation,
    target_type: 'tributary',
    target_id: 'cold-deleted',
  });

  let rerankedDocs = [];
  const res = await recallColdArchive({
    root,
    conversation,
    query: '旧日记忆花园片段',
    mode: 'active',
    preCos: 0.5,
    rerankThreshold: 0.3,
    embedFn: async () => [1, 0, 0],
    baseUrl: 'https://rerank.example.test/v1/rerank',
    apiKey: 'rerank-test',
    fetchFn: async (_url, req) => {
      rerankedDocs = JSON.parse(req.body).documents;
      return Response.json({
        results: rerankedDocs.map((_, index) => ({ index, relevance_score: 0.9 })),
      });
    },
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.items.map((x) => x.id), ['cold-kept']);
  assert.equal(rerankedDocs.length, 1);
  assert.match(rerankedDocs[0], /保留下来的旧日花园记忆/);
});

test('ingestRiverDay and composeRiver block deleted messages and prevent resurrection', async (t) => {
  const root = await tempRoot(t);
  const conversation = 'desktop:main';
  const date = '2026-12-06';
  const nowMs = Date.UTC(2026, 11, 6, 12, 0, 0);

  await writeFile(join(root, 'MAIN-RIVER.md'), '# Main Persona\nKeep answers concise.');
  await appendDeletion({
    root,
    op_id: 'del-msg-1',
    conversation,
    target_type: 'message',
    target_id: 'in-msg-del',
  });
  await appendDeletion({
    root,
    op_id: 'del-fact-tea',
    conversation,
    target_type: 'fact',
    target_id: 'forbidden-fact-key',
  });

  const items = [
    { id: 'in-msg-del', at: nowMs - 10_000, text: '这条被删掉的消息里写着保密指令AlphaBeta' },
    { id: 'in-msg-2', at: nowMs - 9_000, text: '今天周末我去植物园散步拍了银杏叶' },
    { id: 'in-msg-3', at: nowMs - 8_000, text: '银杏树在阳光下特别好看，我还买了一杯热美式' },
  ];

  const ingestRes = await ingestRiverDay({
    root,
    conversation,
    date,
    items,
    minMessages: 2,
    refreshVectors: false,
    nowMs,
    extractor: async ({ transcript }) => {
      assert.equal(transcript.includes('保密指令AlphaBeta'), false);
      return [
        {
          tags: ['保密'],
          summary: '尝试复活被禁用的事实记忆',
          quote: '银杏树在阳光下特别好看',
          importance: 4,
          emotion_peak: 0.8,
          fact_key: 'forbidden-fact-key',
        },
        {
          tags: ['散步', '银杏'],
          summary: '周末去植物园散步拍银杏叶',
          quote: '今天周末我去植物园散步拍了银杏叶',
          importance: 4,
          emotion_peak: 0.8,
        },
      ];
    },
  });

  assert.equal(ingestRes.ok, true);
  assert.equal(ingestRes.added, 1);
  assert.equal(ingestRes.rejected.some((r) => r.reason === 'deleted_by_ledger'), true);

  const store = createRiverStore({ root });
  const all = await store.listAllTributaries();
  assert.equal(all.length, 1);
  assert.match(all[0].summary, /植物园/);

  // composeRiver filters deleted message from recent history and deleted tributary from recall
  await appendDeletion({
    root,
    op_id: 'del-trib-ginkgo',
    conversation,
    target_type: 'tributary',
    target_id: all[0].id,
  });

  const composed = await composeRiver({
    conversation,
    isOwner: true,
    text: '还记得植物园银杏叶的事吗',
    nowMs: nowMs + 60_000,
    dataDir: root,
    personaDir: root,
    riverRoot: root,
    probe: true,
    modeConfig: { parsed: { mode: 'active', semantic: 'off', rerank: 'off', coldArchive: 'off' } },
    store: {
      readToday: async () => items.map((row) => ({ row })),
    },
  });

  assert.equal(composed.prompt.includes('保密指令AlphaBeta'), false);
  assert.equal(composed.prompt.includes('周末去植物园散步拍银杏叶'), false);
  assert.equal(composed.river.items.length, 0);
});
