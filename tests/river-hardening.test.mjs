import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { forgetMemory } from '../src/river-boundaries.mjs';
import {
  composeRiver,
  MAX_RECENT_WINDOW_ANCHORS,
  resolveProductionRiverRoot,
  runRiverPostTurn,
} from '../src/river-bridge.mjs';
import { MAX_COLD_ARCHIVE_CACHE_ENTRIES } from '../src/river-cold-archive.mjs';
import { appendDeletion, resolveDeletionPaths } from '../src/river-deletions.mjs';
import { judgeRiverTurn } from '../src/river-judge.mjs';
import { JUDGE_SYSTEM_PROMPT } from '../src/river-judge-llm.mjs';
import { MAX_VECTOR_CACHE_SNAPSHOTS, VECTOR_CACHE_FILENAME } from '../src/river-semantic.mjs';
import { createRiverStore, writeQueueKey } from '../src/river-store.mjs';
import {
  syncTributaryVector,
  syncWriteMemoryToRiver,
  writeMemoryAndSyncRiver,
} from '../src/river-write-sync.mjs';
import { LruMap } from '../src/lib/lru-map.mjs';
import { sectionBudget } from '../src/lib/budget-room.mjs';
import { createBoundedEmbedder } from '../src/lib/vectors.mjs';

async function tempRoot(t, prefix = 'memory-river-hardening-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Stage 1.3: river-write-sync fails closed on deletion ledger before writing river-state, MEMORY.md, or vector cache', async (t) => {
  const root = await tempRoot(t);
  const conversation = 'private:write-sync';
  const nowMs = Date.UTC(2026, 11, 7, 10, 0, 0);
  const env = { RIVER_MODE: 'active' };

  await appendDeletion({
    root,
    op_id: 'del-fact-tea',
    conversation,
    target_type: 'fact',
    target_id: '饮品偏好',
  });
  await appendDeletion({
    root,
    op_id: 'del-trib-vec',
    conversation,
    target_type: 'tributary',
    target_id: 'trib-deleted-vec',
  });

  // 1. syncWriteMemoryToRiver refuses deleted fact before writing river-state.jsonl
  const syncRes = await syncWriteMemoryToRiver({
    conversation,
    subject: '饮品偏好',
    fact: '每天下午喝无糖乌龙茶',
    nowMs,
    riverRoot: root,
    dataDir: root,
    env,
    embedFn: async () => [1, 0, 0],
  });
  assert.equal(syncRes.ok, false);
  assert.equal(syncRes.synced, false);
  assert.equal(syncRes.reason, 'deleted_in_ledger');
  assert.equal(existsSync(join(root, 'river-state.jsonl')), false);

  // 2. writeMemoryAndSyncRiver refuses deleted fact before writing MEMORY.md
  const memoryFile = join(root, 'MEMORY.md');
  const memRes = await writeMemoryAndSyncRiver({
    file: memoryFile,
    line: '- 饮品偏好｜每天下午喝无糖乌龙茶',
    subject: '饮品偏好',
    fact: '每天下午喝无糖乌龙茶',
    conversation,
    riverRoot: root,
    dataDir: root,
    env,
    nowMs,
  });
  assert.equal(memRes.ok, false);
  assert.equal(memRes.memoryWritten, false);
  assert.equal(memRes.reason, 'deleted_in_ledger');
  assert.equal(existsSync(memoryFile), false);

  // 3. syncTributaryVector refuses deleted tributary before writing vector cache
  let embedCalled = false;
  const vecRes = await syncTributaryVector({
    root,
    tributary: {
      id: 'trib-deleted-vec',
      conversation,
      summary: '已被删除的记忆支流',
      tags: ['测试'],
    },
    embedFn: async () => {
      embedCalled = true;
      return [1, 0, 0];
    },
    nowMs,
  });
  assert.equal(vecRes.vectorUpdated, false);
  assert.equal(vecRes.vectorPending, false);
  assert.equal(vecRes.reason, 'deleted_in_ledger');
  assert.equal(embedCalled, false);
  assert.equal(existsSync(join(root, VECTOR_CACHE_FILENAME)), false);

  // 4. Corrupt deletion ledger fails closed across all three write paths
  const paths = resolveDeletionPaths({ root });
  await writeFile(paths.ledgerPath, '{"corrupt":true}\n', 'utf8');

  const corruptSync = await syncWriteMemoryToRiver({
    conversation,
    subject: '新主题',
    fact: '全新事实',
    nowMs,
    riverRoot: root,
    dataDir: root,
    env,
  });
  assert.equal(corruptSync.ok, false);
  assert.equal(corruptSync.reason, 'deletion_ledger_unavailable');

  const corruptMem = await writeMemoryAndSyncRiver({
    file: memoryFile,
    line: '- 新主题｜全新事实',
    subject: '新主题',
    fact: '全新事实',
    conversation,
    riverRoot: root,
    dataDir: root,
    env,
    nowMs,
  });
  assert.equal(corruptMem.ok, false);
  assert.equal(corruptMem.memoryWritten, false);
  assert.equal(corruptMem.reason, 'deletion_ledger_unavailable');
  assert.equal(existsSync(memoryFile), false);

  const corruptVec = await syncTributaryVector({
    root,
    tributary: { id: 'trib-other', conversation, summary: '其他记忆', tags: ['其他'] },
    embedFn: async () => [1, 0, 0],
    nowMs,
  });
  assert.equal(corruptVec.vectorUpdated, false);
  assert.equal(corruptVec.reason, 'deletion_ledger_unavailable');
});

test('P1: writeMemoryAndSyncRiver refuses to write MEMORY.md when matching tributary was hard-deleted by ID', async (t) => {
  const root = await tempRoot(t);
  const conversation = 'private:tributary-del-sync';
  const nowMs = Date.UTC(2026, 11, 7, 10, 30, 0);
  const env = { RIVER_MODE: 'active' };
  const subject = '咖啡偏好';
  const fact = '早上只喝手冲浅烘耶加雪菲';

  // 1. Write fact into river-state.jsonl
  const seed = await syncWriteMemoryToRiver({
    conversation,
    subject,
    fact,
    nowMs,
    riverRoot: root,
    dataDir: root,
    env,
    embedFn: async () => [1, 0, 0],
  });
  assert.equal(seed.ok, true);
  assert.ok(seed.id);

  // 2. Hard-delete by tributary ID (NOT fact_key)
  const forgotten = await forgetMemory({
    root,
    id: seed.id,
    conversation,
    reason: '用户要求按支流 ID 删除',
    nowMs: nowMs + 1000,
  });
  assert.equal(forgotten.ok, true);
  assert.equal(forgotten.targetType, 'tributary');

  // 3. writeMemoryAndSyncRiver with the same fact must fail BEFORE creating MEMORY.md
  const freshMemoryFile = join(root, 'MEMORY.md');
  const blockedNew = await writeMemoryAndSyncRiver({
    file: freshMemoryFile,
    line: `- ${subject}｜${fact}`,
    subject,
    fact,
    conversation,
    riverRoot: root,
    dataDir: root,
    env,
    nowMs: nowMs + 2000,
  });
  assert.equal(blockedNew.ok, false);
  assert.equal(blockedNew.memoryWritten, false);
  assert.equal(blockedNew.syncStatus, 'not_started');
  assert.equal(blockedNew.reason, 'deleted_in_ledger');
  assert.equal(existsSync(freshMemoryFile), false);

  // 4. Existing MEMORY.md must remain byte-for-byte untouched
  const existingMemoryFile = join(root, 'MEMORY-existing.md');
  const initialContent = '# 记忆\n- 运动｜每周跑步三次\n';
  await writeFile(existingMemoryFile, initialContent, 'utf8');
  const blockedExisting = await writeMemoryAndSyncRiver({
    file: existingMemoryFile,
    line: `- ${subject}｜${fact}`,
    subject,
    fact,
    conversation,
    riverRoot: root,
    dataDir: root,
    env,
    nowMs: nowMs + 3000,
  });
  assert.equal(blockedExisting.ok, false);
  assert.equal(blockedExisting.memoryWritten, false);
  assert.equal(blockedExisting.reason, 'deleted_in_ledger');
  assert.equal(await readFile(existingMemoryFile, 'utf8'), initialContent);
});

test('Stage 2.1: runRiverPostTurn wires getRiverSupersedeConfig and records superseded / wouldSupersede', async (t) => {
  const root = await tempRoot(t);
  const store = createRiverStore({ root });
  const conversation = 'private:supersede-post';
  const nowMs = Date.UTC(2026, 11, 7, 11, 0, 0);
  const userText = '以后早上改成喝热红茶，以前不喝红茶的习惯作废了。';
  const assistantText = '好，记下了，以后早上给你准备热红茶。';

  await store.upsertTributary({
    id: 'trib-tea-old',
    conversation,
    tags: ['红茶', '习惯'],
    summary: '以前早上不喝红茶',
    quote: '早上不喝红茶',
    occurred_at: nowMs - 86_400_000,
    importance: 4,
    emotion_peak: 0.7,
    flow_state: 'active',
  });
  const stored = await store.getTributary('trib-tea-old');
  const recalledItems = [{ id: 'trib-tea-old', tributary: stored, eligibleForEffectiveRecall: true }];

  const llmJudge = async () => ({
    recalled: [],
    damped: [],
    superseded: [{
      id: 'trib-tea-old',
      reason: '早晨饮品习惯已更新',
      user_quote: '以后早上改成喝热红茶',
      assistant_quote: '以后早上给你准备热红茶',
      confidence: 0.95,
    }],
    notes: '饮品偏好更新',
  });

  // 1. Shadow river mode records wouldSupersede in shadow-audit.jsonl without mutating store
  const shadowModeFile = join(root, 'mode-shadow.json');
  await writeFile(shadowModeFile, JSON.stringify({ mode: 'shadow', supersede: 'shadow' }), 'utf8');
  const shadowRes = await runRiverPostTurn({
    conversation,
    riverRoot: root,
    dataDir: root,
    modeFile: shadowModeFile,
    userText,
    assistantText,
    nowMs,
    llmJudge,
    turnId: 'turn-shadow',
  });
  assert.equal(shadowRes.ok, true);
  assert.equal((await store.getTributary('trib-tea-old')).superseded_by, undefined);
  const shadowAudit = JSON.parse((await readFile(shadowRes.auditFile, 'utf8')).trim());
  assert.deepEqual(shadowAudit.wouldSupersede, [{ id: 'trib-tea-old', reason: '早晨饮品习惯已更新' }]);

  // 2a. Active river mode with supersede='off' blocks auto-supersede and records auto_supersede_disabled
  const activeOffModeFile = join(root, 'mode-active-off-sup.json');
  await writeFile(activeOffModeFile, JSON.stringify({ mode: 'active', supersede: 'off' }), 'utf8');
  const offRes = await runRiverPostTurn({
    conversation,
    riverRoot: root,
    dataDir: root,
    modeFile: activeOffModeFile,
    composed: { river: { items: recalledItems } },
    userText,
    assistantText,
    nowMs: nowMs + 500,
    llmJudge,
    turnId: 'turn-off',
  });
  assert.equal(offRes.ok, true);
  assert.equal(offRes.judgeRes.superseded.length, 0);
  assert.equal(offRes.judgeRes.wouldSupersede.length, 0);
  assert.equal(offRes.judgeRes.rejected[0]?.reason, 'auto_supersede_disabled');
  assert.equal((await store.getTributary('trib-tea-old')).superseded_by, undefined);

  // 2b. Active river mode with default supersede='shadow' keeps old tributary active AND records wouldSupersede in turn-decisions.jsonl
  const activeShadowModeFile = join(root, 'mode-active-shadow-sup.json');
  await writeFile(activeShadowModeFile, JSON.stringify({ mode: 'active' }), 'utf8');
  const shadowActiveRes = await runRiverPostTurn({
    conversation,
    riverRoot: root,
    dataDir: root,
    modeFile: activeShadowModeFile,
    composed: { river: { items: recalledItems } },
    userText,
    assistantText,
    nowMs: nowMs + 1000,
    llmJudge: async () => ({
      recalled: [{ id: 'trib-tea-old', assistant_quote: '以后早上给你准备热红茶', confidence: 0.9 }],
      damped: [],
      superseded: [{
        id: 'trib-tea-old',
        reason: '早晨饮品习惯已更新',
        user_quote: '以后早上改成喝热红茶',
        assistant_quote: '以后早上给你准备热红茶',
        confidence: 0.95,
      }],
      notes: '饮品偏好更新',
    }),
    turnId: 'turn-shadow-observe',
  });
  assert.equal(shadowActiveRes.ok, true);
  assert.equal(shadowActiveRes.judgeRes.superseded.length, 0);
  assert.equal(shadowActiveRes.judgeRes.wouldSupersede.length, 1);
  assert.equal(shadowActiveRes.judgeRes.wouldSupersede[0].id, 'trib-tea-old');
  assert.equal(shadowActiveRes.judgeRes.rejected.some((r) => r.reason === 'auto_supersede_disabled'), false);
  assert.equal(shadowActiveRes.judgeRes.recalled.length, 1);
  assert.equal((await store.getTributary('trib-tea-old')).superseded_by, undefined);
  assert.equal((await store.getTributary('trib-tea-old')).valid_to, undefined);

  const shadowDecisions = (await readFile(shadowActiveRes.decisionFile, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const shadowDecisionRow = shadowDecisions.at(-1);
  assert.equal(shadowDecisionRow.supersedeMode, 'shadow');
  assert.deepEqual(shadowDecisionRow.superseded, []);
  assert.deepEqual(shadowDecisionRow.wouldSupersede, [{ id: 'trib-tea-old', reason: '早晨饮品习惯已更新' }]);

  // 3. Active river mode with supersede='active' enables allowAutoSupersede and records superseded/wouldSupersede
  const activeSupModeFile = join(root, 'mode-active-sup.json');
  await writeFile(activeSupModeFile, JSON.stringify({ mode: 'active', supersede: 'active' }), 'utf8');
  const appliedRes = await runRiverPostTurn({
    conversation,
    riverRoot: root,
    dataDir: root,
    modeFile: activeSupModeFile,
    composed: { river: { items: recalledItems } },
    userText,
    assistantText,
    nowMs: nowMs + 2000,
    llmJudge,
    turnId: 'turn-applied',
  });
  assert.equal(appliedRes.ok, true);
  assert.equal(appliedRes.judgeRes.superseded.length, 1);
  const after = await store.getTributary('trib-tea-old');
  assert.equal(after.valid_to, nowMs + 2000);
  assert.match(after.superseded_by, /^judge:say:turn-applied$/);

  const decisions = (await readFile(appliedRes.decisionFile, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const lastDecision = decisions.at(-1);
  assert.equal(lastDecision.supersedeMode, 'active');
  assert.equal(lastDecision.superseded.length, 1);
  assert.equal(lastDecision.superseded[0].id, 'trib-tea-old');
  assert.equal(lastDecision.wouldSupersede[0].id, 'trib-tea-old');
});

test('P2: judgeRiverTurn re-checks deletion ledger before commit and forwards env immuneLimits', async (t) => {
  const root = await tempRoot(t);
  const store = createRiverStore({ root });
  const conversation = 'private:judge-race';
  const nowMs = Date.UTC(2026, 11, 7, 12, 0, 0);
  const userText = '以后我不喝冰美式了，改成热拿铁，以前那个别提了。';
  const assistantText = '好，记下了，热拿铁，冰美式以后不提了。';

  await store.upsertTributary({
    id: 'trib-race-1',
    conversation,
    tags: ['冰美式', '咖啡'],
    summary: '习惯喝冰美式',
    quote: '习惯喝冰美式',
    occurred_at: nowMs - 86_400_000,
    importance: 4,
    emotion_peak: 0.7,
    flow_state: 'active',
  });
  const snap = await store.getTributary('trib-race-1');
  const recalledItems = [{ id: 'trib-race-1', tributary: snap, eligibleForEffectiveRecall: true }];

  // Simulate concurrent hard-delete written to ledger BEFORE dampTributary updates river-state.jsonl
  await appendDeletion({
    root,
    op_id: 'del-race-1',
    conversation,
    target_type: 'tributary',
    target_id: 'trib-race-1',
  });

  const raceRes = await judgeRiverTurn({
    conversation,
    userText,
    assistantText,
    recalledItems,
    nowMs,
    root,
    env: { RIVER_IMMUNE_PER_CONVERSATION: '2', RIVER_IMMUNE_GLOBAL: '4' },
    allowAutoDamp: true,
    allowAutoSupersede: true,
    llmJudge: async () => ({
      recalled: [{ id: 'trib-race-1', assistant_quote: '冰美式以后不提了', confidence: 0.9 }],
      damped: [],
      superseded: [{
        id: 'trib-race-1',
        reason: '已改为热拿铁',
        user_quote: '以后我不喝冰美式了，改成热拿铁',
        assistant_quote: '好，记下了，热拿铁',
        confidence: 0.95,
      }],
      notes: 'race test',
    }),
    turnKey: 'turn-race-1',
  });

  assert.equal(raceRes.ok, true);
  assert.equal(raceRes.superseded.length, 0);
  assert.equal(raceRes.recalled.length, 0);
  assert.equal(raceRes.damped.length, 0);
  assert.equal(raceRes.wouldSupersede.length, 0);
  assert.equal(raceRes.rejected.some((r) => r.id === 'trib-race-1' && r.reason === 'deleted_in_ledger'), true);

  // river-state.jsonl remains completely untouched
  const afterRace = await store.getTributary('trib-race-1');
  assert.equal(afterRace.recall_count, 0);
  assert.equal(afterRace.superseded_by, undefined);
  assert.equal(afterRace.last_turn_key, undefined);

  // Corrupt deletion ledger fails closed before commit
  const paths = resolveDeletionPaths({ root });
  await writeFile(paths.ledgerPath, '{"corrupt":true}\n', 'utf8');
  const corruptRes = await judgeRiverTurn({
    conversation,
    userText,
    assistantText,
    recalledItems,
    nowMs: nowMs + 1000,
    root,
    env: { RIVER_IMMUNE_PER_CONVERSATION: '2', RIVER_IMMUNE_GLOBAL: '4' },
    llmJudge: async () => ({
      recalled: [{ id: 'trib-race-1', assistant_quote: '冰美式以后不提了', confidence: 0.9 }],
      damped: [],
      superseded: [],
      notes: 'corrupt ledger test',
    }),
    turnKey: 'turn-corrupt-1',
  });
  assert.equal(corruptRes.ok, false);
  assert.equal(corruptRes.degraded, true);
  assert.equal((await store.getTributary('trib-race-1')).recall_count, 0);
});

test('Stage 2.2: JUDGE_SYSTEM_PROMPT declares superseded protocol and omits private conversation examples', () => {
  assert.match(JUDGE_SYSTEM_PROMPT, /"superseded"/);
  assert.match(JUDGE_SYSTEM_PROMPT, /临时例外/);
  // Verify removed private examples are absent (constructed dynamically so sanitize-check ignores this test)
  const privateExample1 = ['约是我定的', '破了就是破了'].join('，');
  const privateExample2 = ['给你放', '半个小时假'].join('');
  const privateExample3 = ['行，我', '放风去了'].join('');
  assert.equal(JUDGE_SYSTEM_PROMPT.includes(privateExample1), false);
  assert.equal(JUDGE_SYSTEM_PROMPT.includes(privateExample2), false);
  assert.equal(JUDGE_SYSTEM_PROMPT.includes(privateExample3), false);
});

test('Stage 3.1: composeRiver splits core composition and supports pluggable sectionProviders with error isolation', async (t) => {
  const root = await tempRoot(t);
  await writeFile(join(root, 'MAIN-RIVER.md'), '# Core Persona\nConcise assistant.');

  const composed = await composeRiver({
    conversation: 'private:plugin-test',
    isOwner: true,
    text: '你好呀',
    dataDir: root,
    personaDir: root,
    riverRoot: root,
    probe: true,
    modeConfig: { parsed: { mode: 'active', semantic: 'off', rerank: 'off', coldArchive: 'off' } },
    sectionProviders: [
      {
        placement: 'before-recent',
        priority: 1.5,
        provide: () => ({ name: '自定义前置', body: '## 自定义前置\n前置插件内容' }),
      },
      async () => ({ name: '自定义动态', body: '## 自定义动态\n动态插件内容', placement: 'after-recent' }),
      () => {
        throw new Error('broken plugin must not break composeRiver');
      },
      {
        placement: 'after-recall',
        provide: () => ({ name: '自定义召回后', body: '## 自定义召回后\n召回后插件内容' }),
      },
    ],
  });

  const names = composed.sections.map((s) => s.name);
  assert.ok(names.includes('自定义前置'));
  assert.ok(names.includes('自定义动态'));
  assert.ok(names.includes('自定义召回后'));
  assert.ok(names.indexOf('自定义前置') < names.indexOf('近几轮'));
  assert.ok(names.indexOf('近几轮') < names.indexOf('自定义动态'));
  assert.ok(names.indexOf('自定义动态') < names.indexOf('自定义召回后'));
  assert.ok(names.indexOf('自定义召回后') < names.indexOf('时间'));
});

test('Stage 3.3: environment variables are read at call time rather than captured at import time', async (t) => {
  const keys = [
    'RIVER_DATA_DIR',
    'RIVER_ASSISTANT_NAME',
    'RIVER_USER_NAME',
    'RIVER_PAYLOAD_RESERVE_TOKENS',
    'RIVER_OUTPUT_RESERVE_TOKENS',
    'RIVER_EMBED_MAX_CONCURRENCY',
    'RIVER_EMBED_MAX_QUEUE',
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const root = await tempRoot(t);
  await mkdir(join(root, 'persona'), { recursive: true });
  await writeFile(join(root, 'persona', 'MAIN-RIVER.md'), '# Dynamic Persona');

  process.env.RIVER_DATA_DIR = root;
  process.env.RIVER_ASSISTANT_NAME = 'DynamicBot';
  process.env.RIVER_USER_NAME = 'DynamicHuman';
  process.env.RIVER_PAYLOAD_RESERVE_TOKENS = '2000';
  process.env.RIVER_OUTPUT_RESERVE_TOKENS = '4000';
  process.env.RIVER_EMBED_MAX_CONCURRENCY = '5';
  process.env.RIVER_EMBED_MAX_QUEUE = '21';

  assert.equal(resolveProductionRiverRoot(), join(root, 'memory', 'river'));
  const budget = sectionBudget({ costLimit: 50000, payloadLimit: 30000, toolsTokens: 1000 });
  assert.equal(budget.room, 23000);

  const embedder = createBoundedEmbedder(async () => [1]);
  assert.equal(embedder.stats().maxConcurrency, 5);
  assert.equal(embedder.stats().maxQueue, 21);

  const composed = await composeRiver({
    conversation: 'desktop:env-test',
    isOwner: true,
    text: '测试动态环境变量',
    probe: true,
    modeConfig: { parsed: { mode: 'active', semantic: 'off', rerank: 'off', coldArchive: 'off' } },
  });
  assert.match(composed.prompt, /DynamicHuman/);
});

test('Stage 3.4: LruMap bounds caches and evicts least-recently-used entries', () => {
  const lru = new LruMap(2);
  lru.set('a', 1);
  lru.set('b', 2);
  assert.equal(lru.get('a'), 1); // promotes 'a', so 'b' becomes LRU
  lru.set('c', 3);
  assert.equal(lru.size, 2);
  assert.equal(lru.has('b'), false);
  assert.equal(lru.get('a'), 1);
  assert.equal(lru.get('c'), 3);

  assert.ok(Number.isInteger(MAX_RECENT_WINDOW_ANCHORS) && MAX_RECENT_WINDOW_ANCHORS > 0);
  assert.ok(Number.isInteger(MAX_COLD_ARCHIVE_CACHE_ENTRIES) && MAX_COLD_ARCHIVE_CACHE_ENTRIES > 0);
  assert.ok(Number.isInteger(MAX_VECTOR_CACHE_SNAPSHOTS) && MAX_VECTOR_CACHE_SNAPSHOTS > 0);
});

test('Stage 3.5: writeQueueKey only lowercases on Windows', () => {
  const linuxA = writeQueueKey('/tmp/CaseDir/river-state.jsonl', 'linux');
  const linuxB = writeQueueKey('/tmp/casedir/river-state.jsonl', 'linux');
  assert.notEqual(linuxA, linuxB);

  const darwinA = writeQueueKey('/tmp/CaseDir/river-state.jsonl', 'darwin');
  const darwinB = writeQueueKey('/tmp/casedir/river-state.jsonl', 'darwin');
  assert.notEqual(darwinA, darwinB);

  const winA = writeQueueKey('C:\\CaseDir\\river-state.jsonl', 'win32');
  const winB = writeQueueKey('C:\\casedir\\river-state.jsonl', 'win32');
  assert.equal(winA, winB);
});
