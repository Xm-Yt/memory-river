import assert from 'node:assert/strict';
import test from 'node:test';
import { runAblationEval } from '../scripts/ablation-eval.mjs';

test('A/B/C/D offline ablation eval enforces 0 deletion leakage on B/C/D and shows F1(D) > F1(A)', async () => {
  const result = await runAblationEval();
  const { A, B, C, D } = result.groups;

  for (const g of [A, B, C, D]) {
    assert.ok(g.precision >= 0 && g.precision <= 1);
    assert.ok(g.recall >= 0 && g.recall <= 1);
    assert.ok(g.f1 >= 0 && g.f1 <= 1);
    assert.ok(g.deletionLeakage >= 0 && g.deletionLeakage <= 1);
  }

  assert.ok(A.deletionLeakage > 0, 'baseline without deletion ledger should leak deleted entries');
  assert.equal(B.deletionLeakage, 0, 'Group B must have 0 deletion leakage');
  assert.equal(C.deletionLeakage, 0, 'Group C must have 0 deletion leakage');
  assert.equal(D.deletionLeakage, 0, 'Group D must have 0 deletion leakage');

  assert.ok(C.recall > B.recall, `expected C.recall (${C.recall}) > B.recall (${B.recall})`);
  assert.ok(D.f1 > C.f1, `expected D.f1 (${D.f1}) > C.f1 (${C.f1})`);
  assert.ok(D.f1 > A.f1, `expected D.f1 (${D.f1}) > A.f1 (${A.f1})`);
});
