import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  classifyHotColdGate,
  composeRiver,
  drainPendingRecallStats,
  forgetMemory,
  resetRecentWindowAnchors,
  runRiverPostTurn,
  STATIC_SYSTEM_SECTION_NAMES,
} from '../src/index.mjs';
import { evaluateTrigger, getSemanticHighBandIds, recallTributaries } from '../src/river-recall.mjs';
import { readRecallStats, recordRecalls } from '../src/river-recall-stats.mjs';
import { createRiverStore, validRiverFollowUp } from '../src/river-store.mjs';
import { refreshRiverVectorCache } from '../src/river-semantic.mjs';
import { ingestRiverDay, verifyFollowUpProgress } from '../src/river-ingest.mjs';
import { appendDeletion, loadDeletionIndex } from '../src/river-deletions.mjs';

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-river-v05-'));
  try {
    return await fn(dir);
  } finally {
    await drainPendingRecallStats();
    resetRecentWindowAnchors();
    await rm(dir, { recursive: true, force: true });
  }
}

async function setupPersona(dir, mainRiver = '# Main River\nCore persona anchor.') {
  const personaDir = join(dir, 'persona');
  await mkdir(personaDir, { recursive: true });
  await writeFile(join(personaDir, 'MAIN-RIVER.md'), mainRiver, 'utf8');
  return personaDir;
}

test('v0.5.0: prepared rule-query reuse matches evaluateTrigger scores identically across candidates', async () => {
  await withTempDir(async (dir) => {
    const nowMs = Date.parse('2026-12-29T10:00:00Z');
    const store = createRiverStore({ root: dir });
    const rows = [
      {
        id: 'trib-q1',
        conversation: 'desktop:main',
        tags: ['乌龙茶', '冷泡'],
        summary: '下午喜欢喝无糖冷泡冻顶乌龙茶，清爽提神。',
        quote: '来一瓶冷泡冻顶乌龙茶。',
        occurred_at: nowMs - 3600_000,
        emotion_peak: 0.7,
        importance: 4,
      },
      {
        id: 'trib-q2',
        conversation: 'desktop:main',
        tags: ['PostgreSQL'],
        summary: '项目数据库迁移到 PostgreSQL 16 完成了索引优化。',
        quote: 'PostgreSQL 16 索引优化完了。',
        occurred_at: nowMs - 7200_000,
        emotion_peak: 0.6,
        importance: 4,
      },
      {
        id: 'trib-q3',
        conversation: 'desktop:main',
        tags: ['徒步'],
        summary: '周末计划去西湖群山徒步。',
        quote: '周末去徒步。',
        occurred_at: nowMs - 10800_000,
        emotion_peak: 0.65,
        importance: 3,
      },
    ];
    for (const row of rows) await store.upsertTributary(row);

    const query = '下午喝什么冻顶乌龙茶，还有 PostgreSQL 进展';
    const res = await recallTributaries({
      conversation: 'desktop:main',
      query,
      nowMs,
      root: dir,
      semanticMode: 'off',
    });

    assert.equal(res.items.length, 2);
    for (const item of res.items) {
      const direct = evaluateTrigger(item.tributary, { matchedTags: [], query });
      assert.equal(item.triggerScore, direct.triggerScore);
      assert.equal(item.tagScore, direct.tagScore);
      assert.equal(item.textScore, direct.textScore);
      assert.deepEqual(item.hitTags, direct.hitTags);
    }
  });
});

test('v0.5.0: recordRecalls rechecks deletion ledger under lock and drainPendingRecallStats waits cleanly', async () => {
  await withTempDir(async (dir) => {
    const nowMs = Date.parse('2026-12-29T10:00:00Z');
    const store = createRiverStore({ root: dir });
    const conv = 'desktop:main';

    await store.upsertTributary({
      id: 'trib-live',
      conversation: conv,
      tags: ['咖啡'],
      summary: '早上固定喝手冲耶加雪菲咖啡。',
      quote: '早上来一杯手冲耶加雪菲。',
      fact_key: 'drink:coffee',
      occurred_at: nowMs - 7200_000,
      emotion_peak: 0.7,
      importance: 4,
    });
    await store.upsertTributary({
      id: 'trib-deleted',
      conversation: conv,
      tags: ['咖啡'],
      summary: '以前常去街角那家手冲咖啡店。',
      quote: '以前常去街角那家咖啡店。',
      fact_key: 'place:old-cafe',
      occurred_at: nowMs - 7200_000,
      emotion_peak: 0.7,
      importance: 4,
    });

    const forgetRes = await forgetMemory({
      root: dir,
      conversation: conv,
      id: 'trib-deleted',
      opId: 'op-del-stats-1',
      nowMs: nowMs - 1000,
    });
    assert.equal(forgetRes.ok, true);

    const writeRes = await recordRecalls({
      root: dir,
      deletionRoot: dir,
      nowMs,
      phase: 'delivered',
      sources: [
        { id: 'trib-live', conversation: conv, fact_key: 'drink:coffee' },
        { id: 'trib-deleted', conversation: conv, fact_key: 'place:old-cafe' },
      ],
    });
    assert.equal(writeRes.ok, true);
    assert.deepEqual(writeRes.updated.map((u) => u.id), ['trib-live']);

    const stats = await readRecallStats({ root: dir, waitForPending: true });
    assert.equal(stats['trib-live']?.recall_count, 1);
    assert.equal(stats['trib-deleted'], undefined);

    // End-to-end composeRiver + runRiverPostTurn with drainPendingRecallStats
    const personaDir = await setupPersona(dir);
    const modeFile = join(dir, 'river-mode.json');
    await writeFile(modeFile, JSON.stringify({ mode: 'active', semantic: 'off', rerank: 'off' }), 'utf8');

    const composed = await composeRiver({
      conversation: conv,
      isOwner: true,
      text: '早上喝什么耶加雪菲咖啡',
      nowMs: nowMs + 1000,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
    });
    await drainPendingRecallStats();
    const afterPresented = await readRecallStats({ root: dir, waitForPending: true });
    assert.ok(afterPresented['trib-live']?.last_presented_at);
    assert.equal(afterPresented['trib-deleted'], undefined);

    const post = await runRiverPostTurn({
      conversation: conv,
      userText: '早上喝什么耶加雪菲咖啡',
      assistantText: '你早上习惯喝手冲耶加雪菲。',
      composed,
      nowMs: nowMs + 2000,
      dataDir: dir,
      riverRoot: dir,
      modeFile,
      llmJudge: async () => ({ recalled: [], damped: [], superseded: [], promoteCandidates: [] }),
    });
    assert.equal(post.ok, true);
    await drainPendingRecallStats();
  });
});

test('v0.5.0: composeRiver emits static/dynamic systemLayout and native historyMessages', async () => {
  await withTempDir(async (dir) => {
    const nowMs = Date.parse('2026-12-29T10:00:00Z');
    const personaDir = await setupPersona(dir, '# Main River\nImmutable core persona.');
    const modeFile = join(dir, 'river-mode.json');
    await writeFile(modeFile, JSON.stringify({ mode: 'active', semantic: 'off', rerank: 'off' }), 'utf8');

    assert.equal(STATIC_SYSTEM_SECTION_NAMES.has('主河道'), true);

    const store = {
      async readToday() {
        return [
          { row: { id: 'm1', self: false, at: nowMs - 60_000, text: '你好呀' } },
          { row: { id: 'm2', self: true, at: nowMs - 30_000, text: '在呢，今天忙什么？' } },
        ];
      },
    };

    const providers = [
      {
        placement: 'before-recent',
        provide: () => ({ name: '工具契约', body: '## 工具契约\n保持输出简洁。', trimable: false, static: true }),
      },
      {
        placement: 'after-recent',
        provide: () => ({ name: '临时状态', body: '## 临时状态\n当前处于专注模式。', trimable: true }),
      },
    ];

    const c1 = await composeRiver({
      conversation: 'desktop:main',
      isOwner: true,
      nativeHistory: true,
      text: '第一句测试问题',
      nowMs,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
      store,
      sectionProviders: providers,
    });

    const c2 = await composeRiver({
      conversation: 'desktop:main',
      isOwner: true,
      nativeHistory: true,
      text: '第二句测试问题',
      nowMs: nowMs + 120_000,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
      store,
      sectionProviders: providers,
    });

    assert.ok(c1.systemLayout);
    assert.ok(c2.systemLayout);
    assert.equal(c1.systemLayout.staticSystemPrompt, c2.systemLayout.staticSystemPrompt);
    assert.match(c1.systemLayout.staticSystemPrompt, /Immutable core persona/);
    assert.match(c1.systemLayout.staticSystemPrompt, /工具契约/);
    assert.doesNotMatch(c1.systemLayout.staticSystemPrompt, /临时状态/);
    assert.match(c1.systemLayout.dynamicSystemPrompt, /临时状态/);
    assert.match(c1.systemLayout.dynamicSystemPrompt, /上面是我的底子，下面是这一句/);
    assert.equal(c1.systemLayout.userTurnPrompt, '第一句测试问题');
    assert.equal(c2.systemLayout.userTurnPrompt, '第二句测试问题');
    assert.deepEqual(c1.historyMessages, [
      { role: 'user', content: '你好呀' },
      { role: 'assistant', content: '在呢，今天忙什么？' },
    ]);
  });
});

test('v0.5.0: overnight short first round-trip keeps lastStretch and yields under tight budget', async () => {
  await withTempDir(async (dir) => {
    const nowMs = Date.parse('2026-12-29T09:00:00+08:00');
    const personaDir = await setupPersona(dir, '# Main River\nShort core.');
    const modeFile = join(dir, 'river-mode.json');
    await writeFile(modeFile, JSON.stringify({ mode: 'active', semantic: 'off', rerank: 'off' }), 'utf8');

    const yesterday = '2026-12-28';
    const historyStore = {
      async readToday() {
        return [
          { row: { id: 'u1', self: false, at: nowMs - 120_000, text: '早安' } },
          { row: { id: 'a1', self: true, at: nowMs - 60_000, sayMessageIds: ['u1'], text: '早呀，昨晚睡得好吗？' } },
        ];
      },
      async listDates() {
        return { dates: [yesterday] };
      },
      async readDate(_conv, day) {
        if (day !== yesterday) return [];
        return [
          { row: { id: 'y1', self: false, at: nowMs - 12 * 3600_000, text: '昨晚我们说到要把发布清单过一遍，明早继续。' } },
          { row: { id: 'y2', self: true, at: nowMs - 11.9 * 3600_000, text: '好，明早先从测试项开始对。' } },
        ];
      },
    };

    const spacious = await composeRiver({
      conversation: 'desktop:main',
      isOwner: true,
      text: '我们接着昨晚的继续吧',
      nowMs,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
      store: historyStore,
    });
    assert.ok(spacious.sections.some((s) => s.name === '上一次说到哪儿'));
    assert.match(spacious.prompt, /发布清单过一遍/);

    // Non-direct reply (missing matching sayMessageIds) should NOT keep overnight stretch when today has rows
    const unrelatedStore = {
      ...historyStore,
      async readToday() {
        return [
          { row: { id: 'u1', self: false, at: nowMs - 120_000, text: '早安' } },
          { row: { id: 'a1', self: true, at: nowMs - 60_000, sayMessageIds: ['other-id'], text: '早呀' } },
        ];
      },
    };
    const withoutDirect = await composeRiver({
      conversation: 'desktop:main',
      isOwner: true,
      text: '继续吧',
      nowMs,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
      store: unrelatedStore,
    });
    assert.equal(withoutDirect.sections.some((s) => s.name === '上一次说到哪儿'), false);
  });
});

test('v0.5.0: sliding-window gap bridge adds bounded 今天早些时候 without crowding baseline sections', async () => {
  await withTempDir(async (dir) => {
    const nowMs = Date.parse('2026-12-29T18:00:00+08:00');
    const personaDir = await setupPersona(dir, '# Main River\nShort core.');
    const modeFile = join(dir, 'river-mode.json');
    await writeFile(modeFile, JSON.stringify({ mode: 'active', semantic: 'off', rerank: 'off' }), 'utf8');

    const longRows = [];
    for (let i = 0; i < 16; i += 1) {
      longRows.push({
        source: { file: '2026-12-29.jsonl', line: i + 1 },
        row: {
          id: `msg-${i + 1}`,
          self: i % 2 === 1,
          at: nowMs - (16 - i) * 60_000,
          text: `第${i + 1}条今日记录：` + '甲'.repeat(230),
        },
      });
    }

    const historyStore = {
      async readToday() {
        return longRows;
      },
    };

    const composed = await composeRiver({
      conversation: 'desktop:main',
      isOwner: true,
      text: '回顾一下今天早上的内容',
      nowMs,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
      store: historyStore,
    });

    const earlierSection = composed.sections.find((s) => s.name === '今天早些时候');
    assert.ok(earlierSection, 'expected 今天早些时候 bridge when hysteresis trims earlier rows');
    assert.match(composed.prompt, /## 今天早些时候/);
    const earlierProvenance = composed.memory.contextSources.find((s) => s.section === '今天早些时候');
    assert.ok(earlierProvenance);
    assert.ok(earlierProvenance.items.length > 0 && earlierProvenance.items.length <= 6);
    assert.equal(earlierProvenance.items.every((item) => item.truncatedOriginal === true && item.state === 'partial'), true);

    // Under tight budget equal to baseline without 今天早些时候, bridge must be dropped rather than shrinking baseline
    const baselineChars = composed.prompt.length - earlierSection.chars - '\n\n---\n\n'.length;
    const baselineOnlyLimit = Math.ceil(baselineChars / 1.3);
    const tight = await composeRiver({
      conversation: 'desktop:main',
      isOwner: true,
      text: '回顾一下今天早上的内容',
      nowMs,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
      store: historyStore,
      inputBudgetTokens: Math.max(100, baselineOnlyLimit),
    });
    assert.equal(tight.sections.some((s) => s.name === '今天早些时候'), false);
    assert.ok(tight.budget.dropped.includes('今天早些时候'));
    assert.equal(tight.recent, composed.recent);
  });
});

test('v0.5.0: classifyHotColdGate evaluates post-budget strong hot hits without leaking candidate IDs', async () => {
  await withTempDir(async (dir) => {
    const nowMs = Date.parse('2026-12-29T10:00:00Z');
    const conv = 'desktop:main';
    const store = createRiverStore({ root: dir });
    const tribStrong = await store.upsertTributary({
      id: 'trib-strong-1',
      conversation: conv,
      tags: ['冻顶乌龙'],
      summary: '长期偏好下午喝无糖冻顶乌龙茶。',
      quote: '我长期偏爱无糖冻顶乌龙茶。',
      occurred_at: nowMs - 86_400_000,
      emotion_peak: 0.8,
      importance: 4,
    });
    const deletionIndex = await loadDeletionIndex({ root: dir, readOnly: true });

    const strongGate = classifyHotColdGate({
      conversation: conv,
      presentedHotItems: [{ id: tribStrong.id, tributary: tribStrong, readOnlyQuote: false }],
      recalledIds: new Set([tribStrong.id]),
      totalHotCount: 1,
      todayTopIds: new Set(),
      deletionIndex,
      semantic: { mode: 'active', calledEmbedding: true, degraded: false, timedOut: false },
      highBandIds: [tribStrong.id],
      rerank: { mode: 'active', calledRerank: true, degraded: false, timedOut: false, rerankPassedIds: [tribStrong.id] },
    });
    assert.equal(strongGate.wouldSkipCold, true);
    assert.equal(strongGate.reason, 'strong_hot_hit');
    assert.equal(strongGate.strongHotCount, 1);
    assert.equal(JSON.stringify(strongGate).includes(tribStrong.id), false);

    // Pinned item excluded from presentable hot hits
    const pinnedGate = classifyHotColdGate({
      conversation: conv,
      presentedHotItems: [{ id: tribStrong.id, tributary: tribStrong, readOnlyQuote: false }],
      totalHotCount: 1,
      todayTopIds: new Set([tribStrong.id]),
      deletionIndex,
      semantic: { mode: 'active', calledEmbedding: true, degraded: false, timedOut: false },
      highBandIds: [tribStrong.id],
      rerank: { mode: 'active', calledRerank: true, degraded: false, timedOut: false, rerankPassedIds: [tribStrong.id] },
    });
    assert.equal(pinnedGate.wouldSkipCold, false);
    assert.equal(pinnedGate.reason, 'no_presentable_hot_hit');

    // End-to-end composeRiver with coldArchive=shadow writes sanitized cold-gate-shadow-audit.jsonl
    const personaDir = await setupPersona(dir);
    const modeFile = join(dir, 'river-mode.json');
    await writeFile(modeFile, JSON.stringify({
      mode: 'active',
      semantic: 'active',
      rerank: 'off',
      coldArchive: 'shadow',
    }), 'utf8');

    const unitVec = [1, 0, 0, 0];
    const cacheFile = join(dir, 'river-vectors.json');
    const refreshRes = await refreshRiverVectorCache({
      root: dir,
      cachePath: cacheFile,
      model: 'mock-embed',
      embedFn: async () => unitVec,
    });
    assert.equal(refreshRes.ok, true);

    const composed = await composeRiver({
      conversation: conv,
      isOwner: true,
      text: '下午喝什么冻顶乌龙',
      nowMs,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
      hotSemanticOptions: {
        cachePath: cacheFile,
        model: 'mock-embed',
        embedFn: async () => unitVec,
      },
    });
    assert.ok(composed.river.coldArchive?.hotColdGate);
    assert.equal(composed.river.coldArchive.hotColdGate.hasHotHit, true);
    assert.equal(composed.river.coldArchive.hotColdGate.reason, 'rerank_inactive_or_degraded');
    assert.equal(composed.river.coldArchive.hotColdGate.wouldSkipCold, false);
    assert.deepEqual(getSemanticHighBandIds(composed.river.semantic), [tribStrong.id]);
    // Audit serialization must not leak candidate IDs
    assert.equal(JSON.stringify(composed.river.coldArchive.hotColdGate).includes(tribStrong.id), false);
    await new Promise((r) => setTimeout(r, 40));
    const auditRaw = await readFile(join(dir, 'cold-gate-shadow-audit.jsonl'), 'utf8');
    assert.equal(auditRaw.includes(tribStrong.id), false);
    assert.match(auditRaw, /rerank_inactive_or_degraded/);
  });
});

test('v0.5.0: verified event outcomes validate follow-ups in store/ingest and pair cleanly in composeRiver', async () => {
  await withTempDir(async (dir) => {
    const day1 = Date.parse('2026-12-27T10:00:00+08:00');
    const day2 = Date.parse('2026-12-28T14:00:00+08:00');
    const nowMs = Date.parse('2026-12-29T10:00:00+08:00');
    const conv = 'desktop:main';
    const store = createRiverStore({ root: dir });

    const parent = await store.upsertTributary({
      id: 'trib-event-1',
      conversation: conv,
      tags: ['排期冲突', '周五上线'],
      summary: '团队就周五上线版本出现排期冲突，暂时搁置等待协调。',
      quote: '周五上线版本的排期冲突还没定下来，先搁置一下。',
      source_message_id: 'msg-day1-1',
      source_message_key: '["User","msg-day1-1"]',
      occurred_at: day1,
      emotion_peak: 0.75,
      importance: 4,
    });

    // Store rejects invalid follows_event_id (same source message)
    await assert.rejects(
      () => store.upsertTributary({
        id: 'trib-bad-follow',
        conversation: conv,
        tags: ['排期冲突'],
        summary: '团队已经解决了周五上线版本的排期冲突。',
        quote: '排期冲突已经解决了。',
        follows_event_id: parent.id,
        source_message_id: 'msg-day1-1',
        source_message_key: '["User","msg-day1-1"]',
        occurred_at: day2,
        emotion_peak: 0.7,
        importance: 4,
      }),
      /Invalid follows_event_id/,
    );

    assert.equal(validRiverFollowUp(parent, {
      id: 'trib-check',
      conversation: conv,
      flow_state: 'active',
      occurred_at: day2,
      source_message_id: 'msg-day2-1',
      source_message_key: '["User","msg-day2-1"]',
    }, nowMs), true);

    // Negated / uncertain outcome must NOT pass verifyFollowUpProgress
    assert.equal(verifyFollowUpProgress(
      parent,
      {
        id: 'trib-neg',
        conversation: conv,
        flow_state: 'active',
        occurred_at: day2,
        source_message_id: 'msg-day2-neg',
        source_message_key: '["User","msg-day2-neg"]',
        tags: ['排期冲突', '周五上线'],
        summary: '团队就周五上线版本的排期冲突已经解决了。',
        quote: '周五上线版本的排期冲突还没解决呢。',
      },
      nowMs,
      { rawText: '周五上线版本的排期冲突还没解决呢。', text: '周五上线版本的排期冲突还没解决呢。' },
      [parent],
    ), false);

    // Ingest with affirmative corroborated outcome attaches follows_event_id
    const quoteText = '刚才复盘时周五上线版本的排期冲突终于解决了，大家达成一致。';
    const ingestRes = await ingestRiverDay({
      conversation: conv,
      date: '2026-12-28',
      root: dir,
      dataDir: dir,
      minMessages: 1,
      refreshVectors: false,
      nowMs,
      items: [
        { id: 'msg-day2-ok', at: day2, text: quoteText },
      ],
      extractor: async () => [{
        tags: ['排期冲突', '周五上线'],
        summary: '周五上线版本的排期冲突已经解决了，团队达成一致。',
        quote: quoteText,
        importance: 4,
        emotion_peak: 0.72,
        follows_event_id: parent.id,
      }],
    });
    assert.equal(ingestRes.added, 1);
    const followId = ingestRes.ids[0];
    const savedFollow = await store.getTributary(followId);
    assert.equal(savedFollow.follows_event_id, parent.id);

    // composeRiver pairs the verified follow-up onto the recalled parent hit
    const personaDir = await setupPersona(dir);
    const modeFile = join(dir, 'river-mode.json');
    await writeFile(modeFile, JSON.stringify({ mode: 'active', semantic: 'off', rerank: 'off' }), 'utf8');

    const composed = await composeRiver({
      conversation: conv,
      isOwner: true,
      text: '之前那个排期冲突怎么样了',
      nowMs,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
    });
    assert.match(composed.river.prompt, /｜后续：周五上线版本的排期冲突已经解决了/);
    assert.ok(composed.river.injectedRecallIds.includes(parent.id));
    assert.ok(composed.river.injectedRecallIds.includes(followId));

    // If follow-up tail is hard-deleted in ledger, pairing is suppressed cleanly
    await appendDeletion({
      op_id: 'op-del-follow-tail',
      conversation: conv,
      target_type: 'tributary',
      target_id: followId,
      deleted_at: nowMs + 1000,
    }, { root: dir });

    const afterDelete = await composeRiver({
      conversation: conv,
      isOwner: true,
      text: '之前那个排期冲突怎么样了',
      nowMs: nowMs + 2000,
      dataDir: dir,
      personaDir,
      riverRoot: dir,
      modeFile,
    });
    assert.doesNotMatch(afterDelete.river.prompt, /｜后续：/);
    assert.equal(afterDelete.river.injectedRecallIds.includes(followId), false);
  });
});
