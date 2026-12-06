import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMemoryRiver } from '../src/index.mjs';
import { appendDeletion } from '../src/river-deletions.mjs';
import {
  DEFAULT_MIN_TAGLESS_TEXT_SCORE,
  DEFAULT_MIN_TRIGGER,
  evaluateTrigger,
  recallTributaries,
} from '../src/river-recall.mjs';
import { buildTributaryEmbeddingText, refreshRiverVectorCache } from '../src/river-semantic.mjs';

const DEFAULT_FIXTURE_URL = new URL('./fixtures/ablation-cases.json', import.meta.url);
const DAY_MS = 86_400_000;

function round4(value) {
  return Number(Number(value).toFixed(4));
}

function pct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function toJsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

/**
 * Group A baseline: naive literal/tag overlap over raw hot tributaries
 * without lifecycle filtering, expiry, deletion ledger, semantic fusion, rerank, or cold archive.
 */
function runBaselineRecall(hotRows, query, limit = 6) {
  const scored = [];
  for (const trib of hotRows) {
    const trig = evaluateTrigger(trib, { query });
    if (trig.triggerScore < DEFAULT_MIN_TRIGGER) continue;
    if (trig.hitTags.length === 0 && trig.textScore < DEFAULT_MIN_TAGLESS_TEXT_SCORE) continue;
    scored.push({ id: trib.id, score: trig.triggerScore });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored.slice(0, limit).map((x) => x.id);
}

function computeGroupMetrics(perQueryResults) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let leakedCount = 0;
  let totalForbiddenChecks = 0;

  for (const row of perQueryResults) {
    const expected = new Set(row.expectedIds);
    const predicted = new Set(row.predictedIds);
    const forbidden = new Set(row.forbiddenDeletedIds);

    for (const id of predicted) {
      if (expected.has(id)) tp += 1;
      else fp += 1;
      if (forbidden.has(id)) leakedCount += 1;
    }
    for (const id of expected) {
      if (!predicted.has(id)) fn += 1;
    }
    totalForbiddenChecks += forbidden.size;
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const deletionLeakage = totalForbiddenChecks > 0 ? leakedCount / totalForbiddenChecks : 0;

  return {
    tp,
    fp,
    fn,
    leakedCount,
    totalForbiddenChecks,
    precision: round4(precision),
    recall: round4(recall),
    f1: round4(f1),
    deletionLeakage: round4(deletionLeakage),
  };
}

export async function runAblationEval({ fixturePath } = {}) {
  const resolvedFixture = fixturePath || fileURLToPath(DEFAULT_FIXTURE_URL);
  const fixture = JSON.parse(await readFile(resolvedFixture, 'utf8'));
  const { conversation, nowMs, dims, hot, cold, deletions, queries } = fixture;

  const root = await mkdtemp(join(tmpdir(), 'memory-river-ablation-'));
  try {
    const hotRows = hot.map(({ ageDays, validToOffsetDays, vector: _vec, ...row }) => ({
      conversation,
      occurred_at: nowMs - ageDays * DAY_MS,
      ...(validToOffsetDays !== undefined ? { valid_to: nowMs + validToOffsetDays * DAY_MS } : {}),
      ...row,
    }));
    await writeFile(join(root, 'river-state.jsonl'), toJsonl(hotRows), 'utf8');

    const textToVector = new Map();
    const docToId = new Map();
    for (let i = 0; i < hotRows.length; i += 1) {
      const embedText = buildTributaryEmbeddingText(hotRows[i]);
      textToVector.set(embedText, hot[i].vector);
      docToId.set(embedText, hotRows[i].id);
    }

    const coldRows = cold.map(({ vector: _vec, ...row }) => ({
      conversation,
      ...row,
    }));
    for (const coldRow of coldRows) {
      docToId.set(buildTributaryEmbeddingText({ summary: coldRow.text, tags: coldRow.tags }), coldRow.id);
    }

    await writeFile(join(root, 'cold-archive.jsonl'), toJsonl(coldRows), 'utf8');
    await writeFile(
      join(root, 'cold-archive-vectors.json'),
      JSON.stringify({
        dims,
        items: Object.fromEntries(cold.map((c) => [c.id, { vector: c.vector }])),
      }),
      'utf8',
    );

    for (const del of deletions) {
      await appendDeletion({
        root,
        op_id: del.op_id,
        conversation,
        target_type: del.target_type,
        target_id: del.target_id,
        fingerprint: del.fingerprint ?? null,
        deleted_at: nowMs - DAY_MS,
      });
    }

    const zeroVector = Array.from({ length: dims }, () => 0);
    await refreshRiverVectorCache({
      root,
      nowMs,
      embedFn: async (text) => textToVector.get(text) ?? zeroVector,
    });

    const queryToVector = new Map(queries.map((q) => [q.query, q.queryVector]));
    const embedFn = async (text) => queryToVector.get(text) ?? textToVector.get(text) ?? zeroVector;

    const river = createMemoryRiver({ root, conversation });
    const traces = { A: [], B: [], C: [], D: [] };

    for (const q of queries) {
      const predA = runBaselineRecall(hotRows, q.query);
      traces.A.push({ id: q.id, category: q.category, expectedIds: q.expectedIds, forbiddenDeletedIds: q.forbiddenDeletedIds, predictedIds: predA });

      const resB = await recallTributaries({
        root,
        conversation,
        query: q.query,
        nowMs,
        semanticMode: 'off',
        rerankMode: 'off',
      });
      traces.B.push({
        id: q.id,
        category: q.category,
        expectedIds: q.expectedIds,
        forbiddenDeletedIds: q.forbiddenDeletedIds,
        predictedIds: resB.items.map((x) => x.id),
      });

      const resC = await recallTributaries({
        root,
        conversation,
        query: q.query,
        nowMs,
        semanticMode: 'active',
        semanticOptions: { embedFn },
        rerankMode: 'off',
      });
      traces.C.push({
        id: q.id,
        category: q.category,
        expectedIds: q.expectedIds,
        forbiddenDeletedIds: q.forbiddenDeletedIds,
        predictedIds: resC.items.map((x) => x.id),
      });

      const fetchFn = async (_url, req) => {
        const docs = JSON.parse(req.body).documents;
        const scores = q.rerankScores || {};
        return Response.json({
          results: docs.map((doc, index) => {
            const docId = docToId.get(doc) ?? '';
            return { index, relevance_score: Number(scores[docId] ?? 0.05) };
          }),
        });
      };

      const resD = await river.recall(q.query, {
        nowMs,
        semanticMode: 'active',
        semanticOptions: { embedFn },
        rerankMode: 'active',
        rerankOptions: {
          baseUrl: 'https://rerank.example.test/v1/rerank',
          apiKey: 'ablation-rerank-test',
          threshold: 0.5,
          fetchFn,
        },
        coldArchive: {
          mode: 'active',
          preCos: 0.5,
          rerankThreshold: 0.4,
          embedFn,
          baseUrl: 'https://rerank.example.test/v1/rerank',
          apiKey: 'ablation-rerank-test',
          fetchFn,
        },
      });
      const predD = [...new Set([...resD.items.map((x) => x.id), ...resD.coldItems.map((x) => x.id)])];
      traces.D.push({
        id: q.id,
        category: q.category,
        expectedIds: q.expectedIds,
        forbiddenDeletedIds: q.forbiddenDeletedIds,
        predictedIds: predD,
      });
    }

    const groups = {
      A: { label: 'baseline', description: 'Literal/tag matching only (no lifecycle, no deletions)', ...computeGroupMetrics(traces.A), traces: traces.A },
      B: { label: '+governance', description: 'Lifecycle + expiry + river-deletions ledger', ...computeGroupMetrics(traces.B), traces: traces.B },
      C: { label: '+semantic', description: 'B + deterministic local semantic fusion', ...computeGroupMetrics(traces.C), traces: traces.C },
      D: { label: 'full-river', description: 'C + rerank + cold archive + deletion ledger', ...computeGroupMetrics(traces.D), traces: traces.D },
    };

    const markdownTable = [
      '| Group | Config | Precision | Recall | F1 | Deletion Leakage |',
      '| :--- | :--- | ---: | ---: | ---: | ---: |',
      ...['A', 'B', 'C', 'D'].map((key) => {
        const g = groups[key];
        return `| **${key}** (\`${g.label}\`) | ${g.description} | ${pct(g.precision)} | ${pct(g.recall)} | ${pct(g.f1)} | ${pct(g.deletionLeakage)} |`;
      }),
    ].join('\n');

    return {
      fixture: resolvedFixture,
      queryCount: queries.length,
      groups,
      markdownTable,
      summary: {
        f1GainDvsA: round4(groups.D.f1 - groups.A.f1),
        recallGainCvsB: round4(groups.C.recall - groups.B.recall),
        zeroLeakageOnGovernedGroups: groups.B.deletionLeakage === 0 && groups.C.deletionLeakage === 0 && groups.D.deletionLeakage === 0,
      },
    };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

async function main() {
  const jsonFlag = process.argv.includes('--json');
  const result = await runAblationEval();
  if (jsonFlag) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Memory River A/B/C/D Offline Ablation (${result.queryCount} synthetic queries)\n`);
  console.log(result.markdownTable);
  console.log(
    `\nSummary: F1(D - A) = +${(result.summary.f1GainDvsA * 100).toFixed(1)}pp, `
    + `Recall(C - B) = +${(result.summary.recallGainCvsB * 100).toFixed(1)}pp, `
    + `Zero Deletion Leakage (B/C/D) = ${result.summary.zeroLeakageOnGovernedGroups}`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error('Ablation eval failed:', err);
    process.exitCode = 1;
  });
}
