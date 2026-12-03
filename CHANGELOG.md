# Changelog

## 0.2.2

- Pair LLM credentials with their provider endpoints. Require an explicit URL for generic credentials and reject matching known credentials against the wrong official provider.
- Extract long transcripts in overlapping windows of at most 16,000 UTF-16 units. Record original quote offsets and commit progress after every window passes validation.
- Check for duplicate evidence across tributary states. Distinct, non-overlapping quotes from the same message can be retained even when their summaries are similar.
- Require explicit opt-in for automatic damping and verified caller authorization for owner context. Reject non-boolean consensus and non-finite confidence.
- Resolve rerank URL and key as a group. Fall back to the legacy retrieval budget when the current setting is blank or invalid.
- Run offline regressions and the quickstart in CI. Use `npm test` on Windows and Linux.

For a custom reranker, set both `RIVER_RERANK_BASE_URL` and `RIVER_RERANK_API_KEY`, or set the equivalent pair of legacy variables. The official SiliconFlow fallback uses `SILICONFLOW_API_KEY`.

## 0.2.1

- Initial public release with local JSONL storage, memory recall and context composition.
