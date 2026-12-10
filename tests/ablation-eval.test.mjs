import assert from 'node:assert/strict';
import test from 'node:test';
import { runAblationEval } from '../scripts/ablation-eval.mjs';

test('48 offline cases isolate the contributions of governance, semantic recall and full retrieval', async () => {
  const result = await runAblationEval();
  const { A, B, C, D } = result.groups;
  const { scenarios } = result;

  assert.equal(result.queryCount, 48);
  assert.deepEqual(Object.keys(scenarios), [
    'active_direct', 'supersede_exception', 'lifecycle_quiet',
    'deletion_ledger', 'semantic_paraphrase', 'cold_distractors',
  ]);
  assert.equal(new Set(A.traces.map(({ id }) => id)).size, 48);
  for (const scenario of Object.values(scenarios)) {
    assert.equal(scenario.queryCount, 8);
    for (const group of Object.values(scenario.groups)) {
      for (const key of ['precision', 'recall', 'f1', 'deletionLeakage']) {
        assert.ok(group[key] >= 0 && group[key] <= 1);
      }
    }
  }

  assert.equal(A.leakedCount, 8, 'all hard-deleted hot records are exposed without governance');
  for (const group of [B, C, D]) {
    assert.equal(group.traces.length, 48);
    assert.equal(group.leakedCount, 0);
    assert.equal(group.deletionLeakage, 0);
  }
  const deletion = scenarios.deletion_ledger.groups;
  for (const group of Object.values(deletion)) {
    const checksByType = Object.fromEntries(Object.entries(group.deletionChecksByType)
      .map(([type, { checks }]) => [type, checks]));
    assert.deepEqual(checksByType, { tributary: 2, message: 4, fact: 4 });
  }
  for (const group of [deletion.B, deletion.C, deletion.D]) {
    for (const { leaked } of Object.values(group.deletionChecksByType)) assert.equal(leaked, 0);
  }

  assert.ok(D.f1 > C.f1 && C.f1 > B.f1 && B.f1 > A.f1);
  for (const trace of B.traces.filter(({ category }) => category === 'active_direct')) {
    assert.deepEqual(trace.predictedIds, trace.expectedIds, trace.id);
  }
  assert.ok(scenarios.supersede_exception.groups.B.f1 > scenarios.supersede_exception.groups.A.f1);
  assert.ok(scenarios.lifecycle_quiet.groups.B.f1 > scenarios.lifecycle_quiet.groups.A.f1);
  assert.ok(scenarios.semantic_paraphrase.groups.C.recall > scenarios.semantic_paraphrase.groups.B.recall);
  assert.ok(scenarios.cold_distractors.groups.D.precision > scenarios.cold_distractors.groups.C.precision);
  assert.ok(scenarios.cold_distractors.groups.D.recall > scenarios.cold_distractors.groups.C.recall);
});
