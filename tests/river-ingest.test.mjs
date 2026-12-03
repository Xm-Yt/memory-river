import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLlmRiverExtractor, ingestRiverDay } from '../src/river-ingest.mjs';
import { createRiverStore } from '../src/river-store.mjs';

const conversation = 'private:example';
const date = '2026-01-02';
const time = Date.parse('2026-01-02T10:00:00Z');
const quote = 'we booked the library for Saturday';
const message = {
  id: 'message-1',
  at: time,
  text: quote + ' and invited the study group. Later we bought flower seeds.',
};
const candidate = {
  summary: 'The group confirmed the weekend venue.',
  quote,
  tags: ['library', 'booking'],
  importance: 4,
  emotion_peak: 0.6,
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'memory-river-ingest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    options: { root, conversation, date, nowMs: time, items: [message], minMessages: 1, minNewMessages: 1, refreshVectors: false },
    progressPath: join(root, 'ingest-state.json'),
    store: createRiverStore({ root }),
  };
}

for (const [state, earlierQuote, extra] of [
  ['active', 'booked the library', {}],
  ['damped', 'the library for Saturday and invited', {}],
  ['merged', quote, { merged_into: 'another-record' }],
  ['active', quote, { superseded_by: 'replacement-record', legacy: true }],
]) {
  test(`F02: overlapping source quote stays deduplicated against ${extra.legacy ? 'legacy superseded' : state}`, async (t) => {
    const { options, store } = await fixture(t);
    const { legacy, ...recordFields } = extra;
    await store.upsertTributary({
      id: 'old-record',
      conversation,
      flow_state: state,
      summary: 'Reservations secured for a reading-room gathering.',
      quote: earlierQuote,
      source_message_id: message.id,
      ...(legacy ? {} : { source_message_key: JSON.stringify([process.env.RIVER_USER_NAME || 'User', message.id]) }),
      ...recordFields,
    });
    const result = await ingestRiverDay({ ...options, extractor: async () => [candidate] });
    assert.equal(result.added, 0);
    assert.equal(result.rejected[0]?.reason, 'duplicate_source_quote');
    assert.deepEqual((await store.listAllTributaries()).map((row) => row.id), ['old-record']);
  });
}

test('F02: a different, disjoint fact in the same source can be added', async (t) => {
  const { options, store } = await fixture(t);
  await store.upsertTributary({
    id: 'old-record',
    conversation,
    flow_state: 'damped',
    summary: candidate.summary,
    quote: candidate.quote,
    source_message_id: message.id,
  });
  const result = await ingestRiverDay({
    ...options,
    extractor: async () => [{
      ...candidate,
      summary: 'The gardener purchased supplies for spring planting.',
      quote: 'we bought flower seeds',
      tags: ['gardening'],
    }],
  });
  assert.equal(result.added, 1);
  assert.equal((await store.getTributary(result.ids[0])).flow_state, 'active');
});

function extractorFor(content, finishReason) {
  return createLlmRiverExtractor({
    env: { DEEPSEEK_API_KEY: 'test-credential' },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ choices: [{ finish_reason: finishReason, message: { content } }] }),
    }),
  });
}

test('F03: a failed extraction leaves existing progress intact and the same turn retryable', async (t) => {
  const { options, progressPath, store } = await fixture(t);
  await ingestRiverDay({ ...options, extractor: extractorFor('{"tributaries":[]}', 'stop') });
  const originalProgress = await readFile(progressPath, 'utf8');
  const newMessage = { ...message, id: 'message-2', at: time + 10, text: 'They planted tulips next to the greenhouse.' };
  const next = { ...options, items: [message, newMessage], turnKey: 'turn-2' };
  const validJson = '{"tributaries":[]}';
  const validCandidate = JSON.stringify({ tributaries: [candidate] });
  const failures = [
    [extractorFor('{invalid json', 'stop'), /Invalid JSON/],
    [extractorFor('Response: ' + validJson, 'stop'), /Invalid JSON/],
    [extractorFor('{"tributaries":{}}', 'stop'), /schema/],
    [extractorFor(validCandidate.replace('"importance":4', '"importance":"4"'), 'stop'), /schema/],
    [extractorFor(validCandidate.replace('"emotion_peak":0.6', '"emotion_peak":1e400'), 'stop'), /schema/],
    [extractorFor(validCandidate.replace('"quote":', '"unused_quote":'), 'stop'), /schema/],
    [extractorFor(validJson, 'length'), /Incomplete/],
    [extractorFor(validJson, undefined), /Incomplete/],
    [createLlmRiverExtractor({
      env: { DEEPSEEK_API_KEY: 'test-credential' },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ choices: { 0: { finish_reason: 'stop', message: { content: validJson } } } }),
      }),
    }), /Incomplete/],
    [async () => null, /schema/],
    [async () => { throw new Error('offline fetch failed'); }, /offline fetch failed/],
  ];

  for (const [extractor, error] of failures) {
    await assert.rejects(() => ingestRiverDay({ ...next, extractor }), error);
    assert.equal(await readFile(progressPath, 'utf8'), originalProgress);
    assert.deepEqual(await store.listAllTributaries(), []);
  }

  const accepted = { ...candidate, quote: 'They planted tulips next to the greenhouse' };
  const success = await ingestRiverDay({
    ...next,
    extractor: extractorFor(JSON.stringify({ tributaries: [accepted] }), 'stop'),
  });
  assert.equal(success.added, 1);
  const progress = JSON.parse(await readFile(progressPath, 'utf8'))[conversation + '::' + date];
  assert.equal(progress.last_processed_msg_id, newMessage.id);
  assert.ok(progress.applied_turn_keys.includes('turn-2'));
});

test('F03: a failed first extraction creates no cursor, while a valid empty one does', async (t) => {
  const { options, progressPath } = await fixture(t);
  await assert.rejects(() => ingestRiverDay({ ...options, extractor: extractorFor('{}', 'stop') }), /schema/);
  await assert.rejects(() => readFile(progressPath), { code: 'ENOENT' });
  const result = await ingestRiverDay({ ...options, extractor: extractorFor('{"tributaries":[]}', 'stop') });
  assert.equal(result.added, 0);
  const progress = JSON.parse(await readFile(progressPath, 'utf8'))[conversation + '::' + date];
  assert.equal(progress.last_processed_msg_id, message.id);
});


test('F02: similar summaries do not discard separate west and east room bookings from one message', async (t) => {
  const { options, store } = await fixture(t);
  const west = 'we reserved the west library room for Saturday';
  const east = 'we reserved the east library room for Sunday';
  await store.upsertTributary({
    id: 'west-booking', conversation, flow_state: 'damped',
    source_message_id: message.id, quote: west, summary: 'Library room reservation confirmed for Saturday',
  });
  const result = await ingestRiverDay({
    ...options,
    items: [{ ...message, text: west + '. Later, ' + east + '.' }],
    extractor: async () => [{ ...candidate, quote: east, summary: 'Library room reservation confirmed for Sunday' }],
  });
  assert.equal(result.added, 1);
  assert.equal((await store.getTributary(result.ids[0])).quote, east);
});

test('F05: UTF-16 windows cover a long message, protect emoji and anchor original evidence', async (t) => {
  const { options, store } = await fixture(t);
  const firstQuote = 'The \topening   landmark is the old observatory';
  const overlapQuote = 'Overlap marker near the boundary';
  const lastQuote = 'We delivered the telescope at the end';
  const displayName = process.env.RIVER_USER_NAME || 'User';
  const prefixLength = '[00:00] '.length + displayName.length + 1;
  const bodyHead = firstQuote + '. ';
  const renderedHead = bodyHead.replace(/\s+/g, ' ');
  const emojiCrossingStart = 15999 - 256 - 1;
  const beforeOverlap = bodyHead + 'x'.repeat(emojiCrossingStart - prefixLength - renderedHead.length) + '🛰️';
  const middle = ' ' + overlapQuote + ' ';
  const renderedSoFar = (beforeOverlap + middle).replace(/\s+/g, ' ');
  const body = beforeOverlap + middle + 'y'.repeat(15999 - prefixLength - renderedSoFar.length)
    + '😀' + 'z'.repeat(18500) + ' ' + lastQuote;
  const windows = [];
  const result = await ingestRiverDay({
    ...options,
    items: [{ ...message, text: '  ' + body }],
    extractor: async ({ transcript }) => {
      windows.push(transcript);
      return [
        { ...candidate, quote: firstQuote.replace(/\s+/g, ' '), summary: 'Original observatory identified as a landmark.' },
        { ...candidate, quote: overlapQuote, summary: 'A marker was spotted near the bridge.' },
        { ...candidate, quote: lastQuote, summary: 'Telescope delivery completed before departure.' },
      ].filter((row) => transcript.includes(row.quote));
    },
    maxPerDay: 5,
  });

  assert.ok(windows.length >= 3);
  assert.equal(windows[0].length, 15999);
  assert.equal(windows[1].startsWith('🛰️'), true);
  assert.ok(windows[1].includes('😀'));
  assert.equal(windows.filter((window) => window.includes(overlapQuote)).length, 2);
  for (const window of windows) {
    assert.ok(window.length <= 16000);
    assert.doesNotMatch(window, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  }

  assert.equal(result.added, 3);
  const records = await store.listAllTributaries();
  assert.deepEqual(records.map((row) => row.quote), [firstQuote, overlapQuote, lastQuote]);
  for (const row of records) {
    assert.equal(row.source_quote_start, ('  ' + body).indexOf(row.quote));
    assert.equal(('  ' + body).slice(row.source_quote_start, row.source_quote_end), row.quote);
  }
});

test('F05: a later truncated chunk leaves progress and ledger untouched, then the full day can retry', async (t) => {
  const { options, progressPath, store } = await fixture(t);
  const firstQuote = 'The committee approved the budget';
  const lastQuote = 'The final delivery arrived late';
  const input = {
    ...options,
    items: [{ ...message, text: firstQuote + ' ' + 'x'.repeat(20000) + ' ' + lastQuote }],
  };
  let calls = 0;
  await assert.rejects(() => ingestRiverDay({
    ...input,
    extractor: async (params) => {
      calls += 1;
      if (calls === 1) return [{ ...candidate, quote: firstQuote }];
      return extractorFor('{"tributaries":[]}', 'length')(params);
    },
  }), /Incomplete/);
  assert.equal(calls, 2);
  await assert.rejects(() => readFile(progressPath), { code: 'ENOENT' });
  assert.deepEqual(await store.listAllTributaries(), []);

  const result = await ingestRiverDay({
    ...input,
    extractor: async () => [{ ...candidate, quote: firstQuote }],
  });
  assert.equal(result.added, 1);
  assert.equal(result.rejected[0]?.reason, 'quote_not_found');
  const progress = JSON.parse(await readFile(progressPath, 'utf8'))[conversation + '::' + date];
  assert.equal(progress.last_processed_msg_id, message.id);
});
