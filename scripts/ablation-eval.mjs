import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMemoryRiver } from '../src/index.mjs';
import { appendDeletion } from '../src/river-deletions.mjs';
import { ingestRiverDay } from '../src/river-ingest.mjs';
import {
  DEFAULT_MIN_TAGLESS_TEXT_SCORE,
  DEFAULT_MIN_TRIGGER,
  evaluateTrigger,
  recallTributaries,
} from '../src/river-recall.mjs';
import { buildTributaryEmbeddingText, refreshRiverVectorCache } from '../src/river-semantic.mjs';

const DEFAULT_FIXTURE = 'scripts/fixtures/ablation-cases.json';
const DEFAULT_FIXTURE_URL = new URL('../' + DEFAULT_FIXTURE, import.meta.url);
const DAY_MS = 86_400_000;
const GROUPS = {
  A: { label: 'baseline', description: 'Literal/tag matching on raw hot rows' },
  B: { label: '+governance', description: 'A + lifecycle, supersession and deletion ledger' },
  C: { label: '+semantic', description: 'B + semantic fusion' },
  D: { label: 'full-river', description: 'C + rerank and cold archive' },
};

function pct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function runBaselineRecall(hotRows, query, limit) {
  return hotRows
    .map((row) => ({ id: row.id, ...evaluateTrigger(row, { query }) }))
    .filter((row) => row.triggerScore >= DEFAULT_MIN_TRIGGER &&
      (row.hitTags.length > 0 || row.textScore >= DEFAULT_MIN_TAGLESS_TEXT_SCORE))
    .sort((a, b) => b.triggerScore - a.triggerScore || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map(({ id }) => id);
}

function computeGroupMetrics(traces) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let leakedCount = 0;
  let totalForbiddenChecks = 0;
  const deletionChecksByType = {};

  for (const { expectedIds, predictedIds, forbidden } of traces) {
    const expected = new Set(expectedIds);
    const predicted = new Set(predictedIds);

    for (const id of predicted) {
      if (expected.has(id)) tp += 1;
      else fp += 1;
    }
    for (const id of expected) {
      if (!predicted.has(id)) fn += 1;
    }
    for (const { id, type } of forbidden) {
      const counts = deletionChecksByType[type] ??= { checks: 0, leaked: 0 };
      counts.checks += 1;
      totalForbiddenChecks += 1;
      if (predicted.has(id)) {
        counts.leaked += 1;
        leakedCount += 1;
      }
    }
  }

  return {
    tp,
    fp,
    fn,
    leakedCount,
    totalForbiddenChecks,
    deletionChecksByType,
    precision: tp + fp === 0 ? 1 : tp / (tp + fp),
    recall: tp + fn === 0 ? 1 : tp / (tp + fn),
    f1: 2 * tp + fp + fn === 0 ? 1 : 2 * tp / (2 * tp + fp + fn),
    deletionLeakage: totalForbiddenChecks === 0 ? 0 : leakedCount / totalForbiddenChecks,
  };
}

function renderTable(groups) {
  return [
    '| Group | Config | Precision | Recall | F1 | Deletion Leakage |',
    '| :--- | :--- | ---: | ---: | ---: | ---: |',
    ...Object.entries(groups).map(([key, g]) =>
      `| **${key}** (\`${g.label}\`) | ${g.description} | ${pct(g.precision)} | ${pct(g.recall)} | ${pct(g.f1)} | ${pct(g.deletionLeakage)} |`),
  ].join('\n');
}

async function runCase({ root, conversation, nowMs, vectors, scenario, fixture }) {
  const { id, query, limit = 6, hot, cold = [], deletions = [], ingest, expected, expectZeroOverlap = [] } = fixture;
  const river = createMemoryRiver({ root, conversation });
  const { store } = river;
  const profiles = new Map();
  const aliases = new Map();
  const hotRecords = hot.map(({ quiet, ageDays = 2, validToOffsetDays, vector, relevance, ...row }) => {
    profiles.set(row.id, { vector, relevance });
    return {
      ...row,
      conversation,
      occurred_at: nowMs - ageDays * DAY_MS,
      ...(validToOffsetDays !== undefined ? { valid_to: nowMs + validToOffsetDays * DAY_MS } : {}),
      importance: 4,
      emotion_peak: 0.78,
      decay_policy: 'standard',
    };
  });
  await store.writeTributaries(() => ({ entries: hotRecords }), { nowMs });
  for (const row of hot.filter((record) => record.quiet)) {
    const result = await river.quiet({ id: row.id, nowMs: nowMs - DAY_MS });
    assert.equal(result.ok, true, `${id}: quiet should succeed`);
  }

  if (ingest) {
    const { id: alias, vector, relevance, summary, ...fields } = ingest.candidate;
    const result = await ingestRiverDay({
      root,
      conversation,
      date: new Date(nowMs - DAY_MS).toISOString().slice(0, 10),
      items: [{ id: 'source-turn', text: summary, at: nowMs - DAY_MS }],
      extractor: () => [{ ...fields, summary, quote: summary, importance: 4, emotion_peak: 0.8 }],
      minMessages: 1,
      refreshVectors: false,
      supersedeMode: 'active',
      env: {},
      nowMs: nowMs - DAY_MS,
    });
    assert.equal(result.added, 1, `${id}: ingest should persist the incoming event`);
    assert.deepEqual(result.supersededIds, ingest.exception ? [] : ['previous'], id);
    assert.deepEqual(result.supersedeBlockedIds, ingest.exception ? ['previous'] : [], id);
    assert.equal((await store.getTributary('previous')).superseded_by, ingest.exception ? undefined : result.ids[0], id);
    aliases.set(result.ids[0], alias);
    profiles.set(result.ids[0], { vector, relevance });
  }

  const hotRows = await store.listAllTributaries();
  for (const targetId of expectZeroOverlap) {
    const target = hotRows.find((row) => row.id === targetId);
    assert.ok(target, `${id}: missing zero-overlap target`);
    const hits = evaluateTrigger(target, { query });
    assert.equal(hits.hitTags.length + hits.asciiWordHits + hits.cjkBigramHits, 0, `${id}: lexical overlap`);
  }

  const forbidden = deletions.flatMap((entry) => entry.forbidden.map((id) => ({ id, type: entry.target_type })));
  for (const [index, { forbidden: _ids, ...deletion }] of deletions.entries()) {
    await appendDeletion({
      ...deletion,
      root,
      conversation,
      op_id: `ablation-delete-${index}`,
      deleted_at: nowMs - DAY_MS,
    });
  }

  const docs = new Map();
  const registerDoc = (text, profile, rowId) => {
    assert.ok(vectors[profile.vector], `${id}: unknown vector ${profile.vector}`);
    assert.ok(!docs.has(text), `${id}: duplicate embedding document`);
    docs.set(text, { ...profile, id: rowId });
  };
  for (const row of hotRows) {
    registerDoc(buildTributaryEmbeddingText(row), profiles.get(row.id), row.id);
  }
  const cache = await refreshRiverVectorCache({ root, embedFn: (text) => vectors[docs.get(text).vector] });
  assert.equal(cache.embeddedCount, hotRows.length, `${id}: hot vector cache incomplete`);

  if (cold.length) {
    const records = [];
    const items = {};
    for (const { vector, relevance, ...row } of cold) {
      registerDoc(buildTributaryEmbeddingText({ summary: row.text, tags: row.tags }), { vector, relevance }, row.id);
      records.push({ ...row, conversation });
      items[row.id] = { vector: vectors[vector] };
    }
    await writeFile(join(root, 'cold-archive.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    await writeFile(join(root, 'cold-archive-vectors.json'), JSON.stringify({ dims: vectors.topic.length, items }));
  }

  const embedFn = async (text) => {
    assert.equal(text, query.trim(), `${id}: unexpected query embedding input`);
    return vectors.topic;
  };
  const rerankRequests = [];
  const rerankOptions = {
    baseUrl: 'https://rerank.example.test/v1/rerank',
    apiKey: 'ablation-fixture',
    model: 'ablation-fixture',
    env: {},
    fetchFn: async (_url, request) => {
      const { documents } = JSON.parse(request.body);
      rerankRequests.push(...documents.map((doc) => docs.get(doc).id));
      return Response.json({
        results: documents.map((doc, index) => ({ index, relevance_score: docs.get(doc).relevance })),
      });
    },
  };
  const recallOptions = { root, conversation, query, nowMs, limit, rerankMode: 'off' };
  const B = await recallTributaries({ ...recallOptions, semanticMode: 'off' });
  const C = await recallTributaries({ ...recallOptions, semanticMode: 'active', semanticOptions: { embedFn } });
  const D = await river.recall(query, {
    nowMs,
    limit,
    semanticMode: 'active',
    semanticOptions: { embedFn },
    rerankMode: 'active',
    rerankOptions,
    ...(cold.length ? { includeCold: true, coldArchive: { ...rerankOptions, mode: 'active', embedFn } } : {}),
  });
  assert.ok(!B.degraded && !C.degraded && !C.semantic?.degraded && !D.diagnostics.degraded &&
    !D.diagnostics.hot?.rerank?.degraded, `${id}: a recall path degraded`);

  const toIds = (rows) => rows.map((row) => row.id);
  const predictions = {
    A: runBaselineRecall(hotRows, query, limit),
    B: toIds(B.items),
    C: toIds(C.items),
    D: [...toIds(D.items), ...toIds(D.coldItems)],
  };
  const knownIds = new Set([...toIds(hotRows).map((id) => aliases.get(id) ?? id), ...toIds(cold)]);
  const forbiddenDeletedIds = forbidden.map(({ id }) => id);
  for (const targetId of [...expected, ...forbiddenDeletedIds]) {
    assert.ok(knownIds.has(targetId), `${id}: annotation references missing record ${targetId}`);
  }
  assert.ok(!rerankRequests.some((rowId) => forbiddenDeletedIds.includes(rowId)), id + ': a deleted record reached rerank');

  return Object.fromEntries(Object.entries(predictions).map(([group, ids]) => [group, {
    id, category: scenario, expectedIds: expected, forbiddenDeletedIds, forbidden,
    predictedIds: [...new Set(ids.map((rowId) => aliases.get(rowId) ?? rowId))],
  }]));
}

export async function runAblationEval({ fixturePath } = {}) {
  const { conversation, nowMs, vectors, scenarios: fixtureScenarios } = JSON.parse(
    await readFile(fixturePath ?? DEFAULT_FIXTURE_URL, 'utf8'),
  );
  const root = await mkdtemp(join(tmpdir(), 'memory-river-ablation-'));
  try {
    const traces = Object.fromEntries(Object.keys(GROUPS).map((group) => [group, []]));
    const scenarios = {};
    const caseIds = new Set();
    for (const [scenario, { title, cases }] of Object.entries(fixtureScenarios)) {
      const scenarioTraces = Object.fromEntries(Object.keys(GROUPS).map((group) => [group, []]));
      for (const fixture of cases) {
        assert.ok(!caseIds.has(fixture.id), `Duplicate ablation case ${fixture.id}`);
        caseIds.add(fixture.id);
        const caseRoot = join(root, String(caseIds.size));
        await mkdir(caseRoot);
        const result = await runCase({ root: caseRoot, conversation, nowMs, vectors, scenario, fixture });
        for (const [group, trace] of Object.entries(result)) {
          traces[group].push(trace);
          scenarioTraces[group].push(trace);
        }
      }
      const groups = Object.fromEntries(Object.entries(GROUPS).map(([group, config]) =>
        [group, { ...config, ...computeGroupMetrics(scenarioTraces[group]) }]));
      scenarios[scenario] = { title, queryCount: cases.length, groups };
    }
    const groups = Object.fromEntries(Object.entries(GROUPS).map(([group, config]) =>
      [group, { ...config, ...computeGroupMetrics(traces[group]), traces: traces[group] }]));
    return {
      fixture: fixturePath ?? DEFAULT_FIXTURE,
      queryCount: caseIds.size,
      groups,
      scenarios,
      markdownTable: renderTable(groups),
      summary: {
        f1GainDvsA: groups.D.f1 - groups.A.f1,
        recallGainCvsB: groups.C.recall - groups.B.recall,
        zeroLeakageOnGovernedGroups: [groups.B, groups.C, groups.D].every((group) => group.leakedCount === 0),
      },
    };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

async function main() {
  const result = await runAblationEval();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Memory River A/B/C/D Offline Ablation (${result.queryCount} synthetic queries)\n`);
  console.log(result.markdownTable);
  for (const { title, queryCount, groups } of Object.values(result.scenarios)) {
    console.log(`\n### ${title} (${queryCount} queries)\n\n${renderTable(groups)}`);
  }
  console.log(
    `\nF1(D - A) = ${(result.summary.f1GainDvsA * 100).toFixed(1)} pp, `
    + `Recall(C - B) = ${(result.summary.recallGainCvsB * 100).toFixed(1)} pp, `
    + `Zero Deletion Leakage (B/C/D) = ${result.summary.zeroLeakageOnGovernedGroups}`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('Ablation eval failed:', err);
    process.exitCode = 1;
  });
}
