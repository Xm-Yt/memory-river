/**
 * Memory River (记忆长河) v0.2.2 — Quickstart Demo
 *
 * 演示流程：
 *   1. 在系统临时目录创建沙盒 riverRoot，写入 examples/river-state.example.jsonl 中的 4 条虚构支流；
 *   2. 调用 recallTributaries() 演示基于时间衰减 + 标签/文本匹配的热河道召回（自动过滤已 damped 的旧账）；
 *   3. 调用 composeRiver() 演示如何将 MAIN-RIVER.example.md 与命中支流拼装成最终上下文；
 *   4. 清理临时沙盒目录。
 *
 * 运行：node examples/quickstart.mjs
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { composeRiver } from '../src/river-bridge.mjs';
import { recallTributaries } from '../src/river-recall.mjs';
import { resolveRecallStatsPath } from '../src/river-recall-stats.mjs';
import { waitForPendingWrite } from '../src/river-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

async function main() {
  const sandboxRoot = await mkdtemp(join(tmpdir(), 'memory-river-quickstart-'));
  try {
    // 1. 准备沙盒状态账本与配置
    const exampleState = await readFile(join(__dirname, 'river-state.example.jsonl'), 'utf8');
    await writeFile(join(sandboxRoot, 'river-state.jsonl'), exampleState, 'utf8');
    const modeConfig = JSON.parse(
      await readFile(join(__dirname, 'river-mode.example.json'), 'utf8'),
    );

    const conversation = 'private:demo-user';
    const userQuery = '周末打算去森林步道徒步，顺便喝杯手冲耶加雪菲，之前那个上线加班的事就别提啦';
    const nowMs = Date.parse('2026-12-01T10:00:00+08:00');

    console.log('=== 1. Recall Tributaries ===');
    console.log('Query:', userQuery);
    const recallResult = await recallTributaries({
      conversation,
      query: userQuery,
      nowMs,
      root: sandboxRoot,
    });

    console.log(`Active matched tributaries: ${recallResult.items.length}`);
    for (const item of recallResult.items) {
      const t = item.tributary;
      console.log(
        `  - [${t.id}] score=${item.score.toFixed(3)} policy=${t.decay_policy} tags=${JSON.stringify(t.tags)}\n    summary: ${t.summary}`,
      );
    }

    console.log('\n=== 2. Compose River Context ===');
    const examplePersona = await readFile(join(__dirname, 'MAIN-RIVER.example.md'), 'utf8');
    await writeFile(join(sandboxRoot, 'MAIN-RIVER.md'), examplePersona, 'utf8');

    const composed = await composeRiver({
      conversation,
      text: userQuery,
      nowMs,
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
