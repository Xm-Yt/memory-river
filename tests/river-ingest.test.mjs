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
