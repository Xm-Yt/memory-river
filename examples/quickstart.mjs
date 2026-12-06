/**
 * Memory River (记忆长河) v0.3.0 — Quickstart Demo
 *
 * 演示流程：
 *   1. 在系统临时目录创建沙盒 riverRoot，初始化 createMemoryRiver；
 *   2. 演示 4-op 完整闭环：write -> recall -> quiet -> restore -> delete；
 *   3. 验证硬删除后 recall 归零、restore 被拒（DELETED_IN_LEDGER）；
 *   4. 调用 composeRiver() 展示系统提示词拼装结果，结束后自动清理临时沙盒目录。
 *
 * 运行：node examples/quickstart.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { composeRiver, createMemoryRiver } from '../src/index.mjs';
import { resolveRecallStatsPath } from '../src/river-recall-stats.mjs';
import { waitForPendingWrite } from '../src/river-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

async function main() {
  const sandboxRoot = await mkdtemp(join(tmpdir(), 'memory-river-quickstart-'));
  try {
    // 1. 准备沙盒初始状态与配置
    const exampleState = await readFile(join(__dirname, 'river-state.example.jsonl'), 'utf8');
    await writeFile(join(sandboxRoot, 'river-state.jsonl'), exampleState, 'utf8');
    const modeConfig = JSON.parse(
      await readFile(join(__dirname, 'river-mode.example.json'), 'utf8'),
    );

    const conversation = 'private:demo-user';
    const nowMs = Date.parse('2026-12-01T10:00:00+08:00');
    const river = createMemoryRiver({ root: sandboxRoot, conversation, modeConfig });

    // 2. Write: 新增一条记忆支流
    console.log('=== 1. Write ===');
    const written = await river.write({
      id: 'trib-20261201-tea01',
      tags: ['乌龙茶', '冷泡', '偏好'],
      summary: '最近下午改喝无糖冷泡冻顶乌龙，提神又不苦涩。',
      quote: '下午还是来一瓶冷泡冻顶乌龙最清爽。',
      fact_key: 'afternoon-drink-oolong',
      importance: 4,
      emotion_peak: 0.75,
      occurred_at: nowMs - 3_600_000,
    }, { nowMs });
    assert.equal(written.ok, true);
    console.log('Written:', written.tributary.id, '->', written.tributary.summary);

    // 3. Recall: 检索命中
    console.log('\n=== 2. Recall ===');
    const userQuery = '周末去森林步道徒步时，下午带瓶冷泡冻顶乌龙还是耶加雪菲好？';
    console.log('Query:', userQuery);
    const recalled1 = await river.recall(userQuery, { nowMs });
    console.log(`Matched tributaries: ${recalled1.items.length}`);
    for (const item of recalled1.items) {
      const t = item.tributary;
      console.log(`  - [${t.id}] score=${item.score.toFixed(3)} tags=${JSON.stringify(t.tags)} | ${t.summary}`);
    }

    // 4. Quiet -> Restore 生命周期演练
    console.log('\n=== 3. Quiet & Restore ===');
    const quieted = await river.quiet({ id: 'trib-20261201-tea01', reason: '暂时不想聊乌龙茶', nowMs: nowMs + 1000 });
    assert.equal(quieted.ok, true);
    assert.equal(quieted.tributary.flow_state, 'damped');
    const recalledAfterQuiet = await river.recall('冷泡冻顶乌龙好喝吗', { nowMs: nowMs + 2000 });
    console.log('Quiet state:', quieted.tributary.flow_state, '| recall count:', recalledAfterQuiet.items.length);

    const restored = await river.restore({
      id: 'trib-20261201-tea01',
      reason: '用户主动重提冷泡乌龙',
      nowMs: nowMs + 3000,
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.tributary.flow_state, 'active');
    console.log('Restored state:', restored.tributary.flow_state);

    // 5. Delete: 硬删除写入哈希链账本，验证归零与拒绝复活
    console.log('\n=== 4. Delete & Zero-Resurrection Guard ===');
    const deleted = await river.delete({ id: 'trib-20261201-tea01', reason: '用户要求彻底忘记乌龙茶偏好', nowMs: nowMs + 4000 });
    assert.equal(deleted.ok, true);
    const recalledAfterDelete = await river.recall('冷泡冻顶乌龙好喝吗', { nowMs: nowMs + 5000 });
    const restoreAfterDelete = await river.restore({ id: 'trib-20261201-tea01', nowMs: nowMs + 6000 });
    assert.equal(recalledAfterDelete.items.some((x) => x.id === 'trib-20261201-tea01'), false);
    assert.equal(restoreAfterDelete.ok, false);
    assert.equal(restoreAfterDelete.errorCode, 'DELETED_IN_LEDGER');
    console.log(
      `Deleted seq=${deleted.ledgerEntry.seq} | post-delete recall=${recalledAfterDelete.items.length} | post-delete restore=${restoreAfterDelete.errorCode}`,
    );

    // 6. Compose River Context (v0.2.2 兼容接口)
    console.log('\n=== 5. Compose River Context ===');
    const examplePersona = await readFile(join(__dirname, 'MAIN-RIVER.example.md'), 'utf8');
    await writeFile(join(sandboxRoot, 'MAIN-RIVER.md'), examplePersona, 'utf8');

    const composed = await composeRiver({
      conversation,
      text: userQuery,
      nowMs: nowMs + 7000,
      personaDir: sandboxRoot,
      riverRoot: sandboxRoot,
      modeConfig,
      dataDir: sandboxRoot,
    });

    console.log('Mode:', modeConfig.mode);
    console.log('Sections:', composed.sections.map((s) => `${s.name}(${s.chars} chars)`).join(', '));
    console.log('Recalled items injected:', composed.river?.items?.length ?? 0);
    console.log('\n--- Assembled System Prompt Preview ---');
    console.log(composed.systemPrompt || composed.prompt || '(empty)');
  } finally {
    await waitForPendingWrite(resolveRecallStatsPath({ root: sandboxRoot }));
    await rm(sandboxRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error('Quickstart failed:', err);
  process.exitCode = 1;
});
