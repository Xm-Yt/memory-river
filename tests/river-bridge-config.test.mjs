import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { composeRiver, runRiverPostTurn } from '../src/river-bridge.mjs';
import { judgeRiverTurn } from '../src/river-judge.mjs';
import { DEFAULT_RERANK_BASE_URL, DEFAULT_RERANK_MODEL, rerankTributaries } from '../src/river-rerank.mjs';
import { createRiverRetrievalBudget } from '../src/river-retrieval-budget.mjs';
import { createRiverStore } from '../src/river-store.mjs';

const conversation = 'private:guest';
const userText = '图书馆预订的事已经结束了';
const assistantText = '图书馆预订的事办完了';
const record = { id: 'booking', conversation, tags: ['图书馆'], quote: userText, summary: '图书馆的预订已确认' };
const suggestion = {
  id: record.id,
  user_quote: userText,
  assistant_quote: assistantText,
  bilateral_consensus: true,
  confidence: 0.9,
};
const recalledItems = [{ id: record.id, tributary: record, eligibleForEffectiveRecall: true }];

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'memory-river-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('F04: strict consensus and finite numeric confidence apply even when automatic damping is enabled', async (t) => {
  const root = await tempRoot(t);
  const store = createRiverStore({ root });
  await store.upsertTributary(record);
  for (const invalid of [
    { bilateral_consensus: 'false' },
    { bilateral_consensus: 1 },
    { confidence: '0.99' },
    { confidence: Infinity },
    { confidence: NaN },
  ]) {
    const result = await judgeRiverTurn({
      conversation, root, userText, assistantText, recalledItems, allowAutoDamp: true,
      llmJudge: async () => ({ damped: [{ ...suggestion, ...invalid }] }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.damped.length, 0);
    assert.equal(result.rejected.length, 1);
    assert.equal((await store.getTributary(record.id)).flow_state, 'active');
  }
});

test('F04: online damping requires true, while recall and read-only previews still work', async (t) => {
  const root = await tempRoot(t);
  const store = createRiverStore({ root });
  await store.upsertTributary(record);
  const modeFile = join(root, 'river-mode.json');
  await writeFile(modeFile, '{"mode":"active"}');
  const llmJudge = async () => ({
    damped: [suggestion],
    recalled: [{ id: record.id, assistant_quote: assistantText, confidence: 0.9 }],
  });

  const preview = await judgeRiverTurn({
    conversation, root, userText, assistantText, recalledItems, llmJudge, dryRun: true,
  });
  assert.equal(preview.wouldDamp.length, 1);
  assert.equal((await store.getTributary(record.id)).flow_state, 'active');

  const options = {
    conversation, riverRoot: root, modeFile, userText, assistantText, llmJudge,
    composed: { river: { items: recalledItems } },
  };
  for (const [turnId, flags] of [['turn-1', {}], ['turn-2', { allowAutoDamp: 'true' }]]) {
    const result = await runRiverPostTurn({ ...options, turnId, ...flags });
    assert.equal(result.ok, true);
    assert.equal(result.judgeRes.damped.length, 0);
    assert.equal(result.judgeRes.recalled.length, 1);
    assert.equal(result.judgeRes.rejected[0].reason, 'auto_damp_disabled');
    assert.equal((await store.getTributary(record.id)).flow_state, 'active');
  }

  const result = await runRiverPostTurn({ ...options, turnId: 'turn-3', allowAutoDamp: true });
  assert.equal(result.ok, true);
  assert.equal(result.judgeRes.damped.length, 1);
  assert.equal((await store.getTributary(record.id)).flow_state, 'damped');
});

test('F06: a guest uses the ordinary private conversation branch unless explicitly authorized', async (t) => {
  const root = await tempRoot(t);
  await writeFile(join(root, 'MAIN-RIVER.md'), '# Example context');
  const options = {
    conversation, dataDir: root, personaDir: root, riverRoot: root, probe: true,
    modeConfig: { parsed: { semantic: 'off', rerank: 'off', coldArchive: 'off' } },
  };
  for (const flags of [{}, { isOwner: 'true' }]) {
    const guest = await composeRiver({ ...options, ...flags });
    assert.match(guest.prompt, /一位私聊对话者/);
    assert.doesNotMatch(guest.prompt, /你们已经互相认识/);
  }
  const owner = await composeRiver({ ...options, isOwner: true });
  assert.match(owner.prompt, /你们已经互相认识/);
  const desktop = await composeRiver({ ...options, conversation: 'desktop:unknown' });
  assert.doesNotMatch(desktop.prompt, /无需重新自我介绍/);
});

test('F07: rerank uses a complete URL and key group, then falls back to SiliconFlow', async () => {
  const currentUrl = 'https://rerank.example.test/v1/rerank';
  const legacyUrl = 'https://legacy.example.test/v1/rerank';
  const env = {
    RIVER_RERANK_API_KEY: ' ',
    RIVER_RERANK_BASE_URL: ' ' + currentUrl + ' ',
    RIVER_RERANK_MODEL: ' example-reranker ',
    RERANK_API_KEY: ' legacy-test ',
    RERANK_BASE_URL: legacyUrl,
    RERANK_MODEL: 'legacy-reranker',
    SILICONFLOW_API_KEY: ' fallback-test ',
  };
  const cases = [
    [{ ...env, RIVER_RERANK_API_KEY: 'preferred-test' }, currentUrl, 'preferred-test', 'example-reranker'],
    [env, legacyUrl, 'legacy-test', 'legacy-reranker'],
    [{ ...env, RERANK_API_KEY: ' ' }, DEFAULT_RERANK_BASE_URL, 'fallback-test', DEFAULT_RERANK_MODEL],
    [{ ...env, RERANK_BASE_URL: ' ', RIVER_RERANK_BASE_URL: ' ', RIVER_RERANK_API_KEY: 'unpaired-test' },
      DEFAULT_RERANK_BASE_URL, 'fallback-test', DEFAULT_RERANK_MODEL],
  ];

  for (const [fixtureEnv, url, key, model] of cases) {
    const requests = [];
    const result = await rerankTributaries({
      env: fixtureEnv, query: 'library', candidates: [{ trib: record }],
      fetchFn: async (target, request) => {
        requests.push([target, request.headers.Authorization, JSON.parse(request.body).model]);
        return { ok: true, json: async () => ({ results: [{ index: 0, relevance_score: 0.9 }] }) };
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(requests, [[url, 'Bearer ' + key, model]]);
  }

  const override = await rerankTributaries({
    env, baseUrl: 'https://override.example.test/v1/rerank', candidates: [{ trib: record }],
    fetchFn: () => assert.fail('an ambient key must not follow an unrelated URL override'),
  });
  assert.equal(override.reason, 'missing_api_key');
});

test('F07: retrieval budget gives precedence to the current name and accepts the old alias', (t) => {
  const deadline = 'RIVER_RETRIEVAL_DEADLINE_MS';
  const legacy = 'RIVER_RETRIEVAL_BUDGET_MS';
  const saved = [process.env[deadline], process.env[legacy]];
  t.after(() => {
    for (const [index, key] of [deadline, legacy].entries()) {
      const value = saved[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  delete process.env[deadline];
  delete process.env[legacy];
  assert.equal(createRiverRetrievalBudget().limitMs, 1100);
  process.env[legacy] = '1250';
  process.env[deadline] = ' ';
  assert.equal(createRiverRetrievalBudget().limitMs, 1250);
  process.env[deadline] = 'invalid';
  assert.equal(createRiverRetrievalBudget().limitMs, 1250);
  process.env[legacy] = '-5';
  assert.equal(createRiverRetrievalBudget().limitMs, 1100);
  process.env[deadline] = '0';
  assert.equal(createRiverRetrievalBudget().limitMs, 0);
  assert.equal(createRiverRetrievalBudget(500).limitMs, 500);
});
