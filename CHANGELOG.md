# Changelog

## 0.3.1

- **Semantic recall defaults to shadow (P-01)**: semantic recall now observes and writes `semantic-shadow-audit.jsonl` without changing recall results; missing vector cache degrades silently to rule-only recall and is recorded in the audit log.
- **Supersede marking (shadow-default ingest)**: ingest/judge can mark new memories as superseding older ones; ingest defaults to shadow, judge auto-supersede defaults to off; shadow audit lines carry IDs/channel/flags only, with no summaries or quotes; ingest receipt `supersedes` is now an array contract.

## 0.3.0

- **Tamper-evident deletion ledger (`src/river-deletions.mjs`, `./deletions`)**:
  - Added a physically isolated SHA-256 hash-chain ledger (`memory-governance/river-deletions.jsonl` + `river-deletions.checkpoint.json`) using cross-process file locks, idempotent `op_id` deduplication, +1 crash roll-forward recovery, and fail-closed verification across `tributary`, `message`, and normalized `fact` targets.
  - Integrated deletion ledger filtering and fail-closed degradation into `recallTributaries`, `recallColdArchive`, `ingestRiverDay`, `readTodayTopTributaries`, and `composeRiver` so deleted records never leak or resurrect.
- **3 host-independent user boundary actions (`src/river-boundaries.mjs`, `./boundaries`)**:
  - Added `forgetMemory` (irreversible hash-chain deletion + active store damping), `quietMemory` (reversible `damped` transition without touching the deletion ledger), and `restoreMemory` (controlled `damped -> active` reopening with strict `DELETED_IN_LEDGER` anti-resurrection guard).
- **4-op public API facade (`src/index.mjs`) with v0.2.2 backward compatibility**:
  - Added `createMemoryRiver({ root, store, conversation, modeConfig, immuneLimits })` exposing `write` (single & batch), `recall` (hot + optional cold archive), `update` (field patch, `quiet`, `restore`, `merge`), and `delete`, plus `forget` / `quiet` / `restore` aliases.
  - Preserved 100% backward compatibility by re-exporting all `river-bridge.mjs` APIs from the package entry point (`./bridge` also added).
- **Offline A/B/C/D ablation benchmark (`scripts/ablation-eval.mjs`) & CI sanitize guard (`scripts/sanitize-check.mjs`)**:
  - Added reproducible offline A/B/C/D ablation evaluation (`npm run eval:ablation`) verifying 0.0% deletion leakage on governed groups and +60.0pp F1 improvement from baseline `A` to `full-river` `D`.
  - Added `npm run sanitize-check` and expanded CI verification across Node 20 and Node 24.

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
