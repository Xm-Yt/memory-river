import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ingestRiverDay } from '../src/river-ingest.mjs';
import { judgeRiverTurn, parseJudgeOutput } from '../src/river-judge.mjs';
import { createRiverStore } from '../src/river-store.mjs';
import { syncWriteMemoryToRiver } from '../src/river-write-sync.mjs';
import { getRiverSupersedeConfig } from '../src/river-bridge.mjs';

const conversation = 'private:example';
const date = '2026-01-02';
const time = Date.parse('2026-01-02T10:00:00Z');
const noEmbed = async () => { throw new Error('embed disabled in test'); };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'memory-river-supersede-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createRiverStore({ root });
  await store.upsertTributary({
    id: 'old-pref',
    conversation,
    flow_state: 'active',
    decay_policy: 'immune',
    tags: ['茉莉绿茶', '偏好'],
    summary: '茉莉绿茶喝法：周末早上泡茉莉绿茶，千万别加糖。',
    quote: '周末早上泡茉莉绿茶，千万别加糖',
    occurred_at: time - 86_400_000,
  });
  return { root, store };
}

function ingestOptions(root, text, candidate, extra = {}) {
  return {
    root,
    conversation,
    date,
    nowMs: time,
    items: [{ id: 'message-1', at: time, text, role: 'user' }],
    minMessages: 1,
    minNewMessages: 1,
    refreshVectors: false,
    force: true,
    extractor: async () => [candidate],
    ...extra,
  };
}

test('supersede: ingest candidate with supersedes marks the old tributary invalid in active mode', async (t) => {
  const { root, store } = await fixture(t);
  const result = await ingestRiverDay(ingestOptions(
    root,
    '以后茉莉绿茶改成加一勺蜂蜜，不加糖那套作废了。',
    {
      tags: ['茉莉绿茶', '蜂蜜', '偏好'],
      summary: '用户明确表示茉莉绿茶以后加一勺蜂蜜，旧的不加糖习惯作废。',
      quote: '以后茉莉绿茶改成加一勺蜂蜜，不加糖那套作废了',
      emotion_peak: 0.6,
      importance: 4,
      supersedes: ['old-pref'],
    },
    { supersedeMode: 'active' },
  ));
  assert.equal(result.added, 1);
  assert.deepEqual(result.supersededIds, ['old-pref']);
  const old = await store.getTributary('old-pref');
  assert.equal(old.superseded_by, result.ids[0]);
  assert.equal(old.valid_to, time);
  const added = await store.getTributary(result.ids[0]);
  assert.deepEqual(added.supersedes, ['old-pref']);
});

test('supersede: temporary exception never supersedes, even if extractor fills supersedes', async (t) => {
  const { root, store } = await fixture(t);
  const result = await ingestRiverDay(ingestOptions(
    root,
    '今天心情好，茉莉绿茶破例加一次糖，就这一次啊。',
    {
      tags: ['茉莉绿茶', '加糖', '破例'],
      summary: '用户今天心情好，茉莉绿茶破例加了一次糖，强调就这一次。',
      quote: '茉莉绿茶破例加一次糖，就这一次啊',
      emotion_peak: 0.5,
      importance: 3,
      supersedes: ['old-pref'],
    },
  ));
  assert.equal(result.added, 1);
  assert.deepEqual(result.supersededIds, []);
  assert.deepEqual(result.supersedeBlockedIds, ['old-pref']);
  const old = await store.getTributary('old-pref');
  assert.equal(old.superseded_by, undefined);
  assert.equal(old.valid_to, undefined);
});

test('supersede: write-sync temporary exception does not replace the long-term preference', async (t) => {
  const { root, store } = await fixture(t);
  const env = { RIVER_MODE: 'active' };
  const seed = await syncWriteMemoryToRiver({
    conversation, subject: '茉莉绿茶喝法', fact: '周末早上泡茉莉绿茶，千万别加糖。',
    nowMs: time - 86_400_000, riverRoot: root, dataDir: root, env,
    decayPolicy: 'immune', decayPolicySetBy: 'test', embedFn: noEmbed,
  });
  const exception = await syncWriteMemoryToRiver({
    conversation, subject: '茉莉绿茶喝法', fact: '今天破例，茉莉绿茶加一次糖，就这一次。',
    nowMs: time, riverRoot: root, dataDir: root, env,
    decayPolicy: 'immune', decayPolicySetBy: 'test', embedFn: noEmbed,
  });
  assert.equal(exception.temporaryException, true);
  assert.equal(exception.supersedes, undefined);
  const old = await store.getTributary(seed.id);
  assert.equal(old.superseded_by, undefined);
});

test('supersede: judge output is parsed, verified with evidence, and gated by allowAutoSupersede', async (t) => {
  const { root, store } = await fixture(t);
  const old = await store.getTributary('old-pref');
  const recalledItems = [{ id: 'old-pref', tributary: old, eligibleForEffectiveRecall: true }];
  const userText = '以后茉莉绿茶改成加一勺蜂蜜，不加糖那套作废了。';
  const assistantText = '好，记下了，以后给你加蜂蜜。';
  const llmJudge = async () => ({
    recalled: [],
    damped: [],
    superseded: [{
      id: 'old-pref', reason: '偏好已被新偏好取代', confidence: 0.95,
      user_quote: '以后茉莉绿茶改成加一勺蜂蜜', assistant_quote: '以后给你加蜂蜜',
    }],
    notes: '',
  });
  assert.equal(parseJudgeOutput(await llmJudge()).superseded[0].id, 'old-pref');

  const gated = await judgeRiverTurn({
    conversation, userText, assistantText, recalledItems, nowMs: time, root, llmJudge,
  });
  assert.deepEqual(gated.superseded, []);
  assert.equal(gated.rejected[0]?.reason, 'auto_supersede_disabled');
  assert.equal((await store.getTributary('old-pref')).superseded_by, undefined);

  const applied = await judgeRiverTurn({
    conversation, userText, assistantText, recalledItems, nowMs: time, root, llmJudge,
    allowAutoSupersede: true,
  });
  assert.equal(applied.superseded.length, 1);
  const after = await store.getTributary('old-pref');
  assert.equal(after.valid_to, time);
  assert.equal(after.superseded_by, 'judge');
});

const honeyCandidate = {
  tags: ['茉莉绿茶', '蜂蜜', '偏好'],
  summary: '用户明确表示茉莉绿茶以后加一勺蜂蜜，旧的不加糖习惯作废。',
  quote: '以后茉莉绿茶改成加一勺蜂蜜，不加糖那套作废了',
  emotion_peak: 0.6,
  importance: 4,
  supersedes: ['old-pref'],
};
const honeyText = '以后茉莉绿茶改成加一勺蜂蜜，不加糖那套作废了。';

test('supersede: default shadow records audit without invalidating the old tributary', async (t) => {
  const { root, store } = await fixture(t);
  const result = await ingestRiverDay(ingestOptions(root, honeyText, honeyCandidate, { env: {}, dataDir: root }));
  assert.equal(result.added, 1);
  assert.equal(result.supersedeMode, 'shadow');
  assert.deepEqual(result.supersededIds, []);
  assert.deepEqual(result.shadowSupersededIds, ['old-pref']);
  const old = await store.getTributary('old-pref');
  assert.equal(old.superseded_by, undefined);
  assert.equal(old.valid_to, undefined);
  const added = await store.getTributary(result.ids[0]);
  assert.equal(added.supersedes, undefined);
  const auditRaw = await readFile(join(root, 'supersede-shadow-audit.jsonl'), 'utf8');
  const audit = auditRaw.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(audit.length, 1);
  // 审计行只保留标识信息：不得含摘要副本，否则 forget 后摘要仍留在日志里绕过遗忘。
  assert.equal('candidateSummary' in audit[0], false);
  assert.equal(auditRaw.includes(honeyCandidate.summary), false);
  assert.equal(auditRaw.includes(honeyCandidate.quote), false);
  assert.equal(audit[0].mode, 'shadow');
  assert.equal(audit[0].candidateId, result.ids[0]);
  assert.deepEqual(audit[0].targets, [{ id: 'old-pref', via: ['supersedes'] }]);
  assert.equal(audit[0].blockedByTemporaryException, false);
});

test('supersede: shadow also gates the fact_key channel and logs blocked exceptions', async (t) => {
  const { root, store } = await fixture(t);
  await store.upsertTributary({
    id: 'old-cat', conversation, flow_state: 'active', decay_policy: 'slow',
    tags: ['猫', '年糕'], summary: '用户的猫叫年糕，怕打雷会钻沙发底。',
    quote: '年糕怕打雷', fact_key: '猫的名字', occurred_at: time - 86_400_000,
  });
  // extractor 误填 fact_key 指向无关记忆：shadow 下只审计、不误杀。
  const misfill = await ingestRiverDay(ingestOptions(root, honeyText, {
    ...honeyCandidate, supersedes: [], fact_key: '猫的名字',
  }, { env: {}, dataDir: root }));
  assert.equal(misfill.added, 1);
  assert.deepEqual(misfill.shadowSupersededIds, ['old-cat']);
  assert.equal((await store.getTributary('old-cat')).superseded_by, undefined);

  const exception = await ingestRiverDay(ingestOptions(
    root,
    '今天心情好，茉莉绿茶破例加一次糖，就这一次啊。',
    {
      tags: ['茉莉绿茶', '加糖', '破例'],
      summary: '用户今天心情好，茉莉绿茶破例加了一次糖，强调就这一次。',
      quote: '茉莉绿茶破例加一次糖，就这一次啊',
      emotion_peak: 0.5, importance: 3, supersedes: ['old-pref'],
    },
    { env: {}, dataDir: root, date: '2026-01-03' },
  ));
  assert.deepEqual(exception.supersedeBlockedIds, ['old-pref']);
  assert.deepEqual(exception.shadowSupersededIds, []);
  const audit = (await readFile(join(root, 'supersede-shadow-audit.jsonl'), 'utf8'))
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(audit[0].targets, [{ id: 'old-cat', via: ['fact_key'] }]);
  assert.equal(audit[1].blockedByTemporaryException, true);
  assert.deepEqual(audit[1].targets, [{ id: 'old-pref', via: ['supersedes'] }]);
});

test('supersede: off mode does not process supersede at all', async (t) => {
  const { root, store } = await fixture(t);
  const result = await ingestRiverDay(ingestOptions(root, honeyText, honeyCandidate, {
    env: { RIVER_SUPERSEDE: 'off' }, dataDir: root,
  }));
  assert.equal(result.supersedeMode, 'off');
  assert.deepEqual(result.supersededIds, []);
  assert.deepEqual(result.shadowSupersededIds, []);
  assert.equal((await store.getTributary('old-pref')).superseded_by, undefined);
  await assert.rejects(() => readFile(join(root, 'supersede-shadow-audit.jsonl'), 'utf8'), /ENOENT/);
});

test('supersede: config priority is mode file > env > shadow default', () => {
  assert.equal(getRiverSupersedeConfig({ env: {} }).supersedeMode, 'shadow');
  assert.equal(getRiverSupersedeConfig({ env: { RIVER_SUPERSEDE: 'active' } }).supersedeMode, 'active');
  assert.equal(getRiverSupersedeConfig({
    env: { RIVER_SUPERSEDE: 'active' },
    modeConfig: { parsed: { supersede: 'off' } },
  }).supersedeMode, 'off');
  assert.equal(getRiverSupersedeConfig({ env: { RIVER_SUPERSEDE: 'bogus' } }).supersedeMode, 'shadow');
});

test('supersede: write-sync writes supersedes as an array and receipt returns an array', async (t) => {
  const { root, store } = await fixture(t);
  const env = { RIVER_MODE: 'active' };
  const seed = await syncWriteMemoryToRiver({
    conversation, subject: '茉莉绿茶喝法', fact: '周末早上泡茉莉绿茶，千万别加糖。',
    nowMs: time - 86_400_000, riverRoot: root, dataDir: root, env,
    decayPolicy: 'immune', decayPolicySetBy: 'test', embedFn: noEmbed,
  });
  const replaced = await syncWriteMemoryToRiver({
    conversation, subject: '茉莉绿茶喝法', fact: '以后茉莉绿茶改成加一勺蜂蜜。',
    nowMs: time, riverRoot: root, dataDir: root, env,
    decayPolicy: 'immune', decayPolicySetBy: 'test', embedFn: noEmbed,
  });
  assert.deepEqual(replaced.supersedes, [seed.id]);
  const saved = await store.getTributary(replaced.id);
  assert.deepEqual(saved.supersedes, [seed.id]);
});
