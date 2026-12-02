import assert from 'node:assert/strict';
import test from 'node:test';
import { createLlmRiverJudge } from '../src/river-judge-llm.mjs';
import { createLlmRiverExtractor } from '../src/river-ingest.mjs';

const deepseekUrl = 'https://api.deepseek.com/chat/completions';
const openaiUrl = 'https://api.openai.com/v1/chat/completions';
const customUrl = 'https://gateway.example.test/v1/chat/completions';

for (const [name, createAdapter] of [
  ['judge', createLlmRiverJudge],
  ['extractor', createLlmRiverExtractor],
]) {
  test(`F01: ${name} keeps credentials paired with the selected endpoint`, async () => {
    const cases = [
      [{ env: { OPENAI_API_KEY: ' openai-test ' } }, openaiUrl, 'openai-test', 'gpt-4o-mini'],
      [{ env: { DEEPSEEK_API_KEY: 'deepseek-test', OPENAI_API_KEY: 'openai-test' } },
        deepseekUrl, 'deepseek-test', 'deepseek-chat'],
      [{ env: { DEEPSEEK_API_KEY: '  ', OPENAI_API_KEY: 'openai-test' } },
        openaiUrl, 'openai-test', 'gpt-4o-mini'],
      [{ env: { RIVER_LLM_API_KEY: 'river-test' } }, deepseekUrl, 'river-test', 'deepseek-chat'],
      [{ env: { RIVER_LLM_BASE_URL: openaiUrl, OPENAI_API_KEY: 'openai-test', DEEPSEEK_API_KEY: 'deepseek-test' } },
        openaiUrl, 'openai-test', 'gpt-4o-mini'],
      [{ baseUrl: customUrl, apiKey: 'custom-test', model: 'custom-model', env: { OPENAI_API_KEY: 'openai-test' } },
        customUrl, 'custom-test', 'custom-model'],
      [{ env: { RIVER_LLM_BASE_URL: customUrl, RIVER_LLM_API_KEY: 'river-test', RIVER_LLM_MODEL: 'custom-model' } },
        customUrl, 'river-test', 'custom-model'],
    ];

    for (const [options, url, key, model] of cases) {
      const requests = [];
      const run = createAdapter({
        ...options,
        fetchImpl: async (target, request) => {
          requests.push([target, request.headers.authorization, JSON.parse(request.body).model, request.redirect]);
          return {
            ok: true,
            json: async () => ({
              choices: [{ finish_reason: 'stop', message: { content: '{"tributaries":[],"recalled":[]}' } }],
            }),
          };
        },
      });
      await run({ date: '2026-01-02', transcript: 'Example transcript' });
      assert.deepEqual(requests, [[url, 'Bearer ' + key, model, 'error']]);
    }
  });

  test(`F01: ${name} rejects a mismatched or unpaired provider key before fetch`, async () => {
    for (const [baseUrl, env] of [
      [deepseekUrl, { OPENAI_API_KEY: 'openai-test' }],
      [openaiUrl, { DEEPSEEK_API_KEY: 'deepseek-test' }],
      [customUrl, { OPENAI_API_KEY: 'openai-test', DEEPSEEK_API_KEY: 'deepseek-test' }],
      ['https://api.openai.com.example.test/v1/chat/completions', { OPENAI_API_KEY: 'openai-test' }],
    ]) {
      const run = createAdapter({ baseUrl, env, fetchImpl: () => assert.fail('fetch must not be called') });
      await assert.rejects(() => run({}), /Missing River LLM API key/);
    }
  });
}
