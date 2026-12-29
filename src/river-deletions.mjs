/**
 * 记忆长河 · 通用独立删除排除账本 (river-deletions.mjs)
 *
 * 职责与硬不变量：
 *   1. 物理隔离路径：<root>/memory-governance/river-deletions.jsonl 与
 *      <root>/memory-governance/river-deletions.checkpoint.json，
 *      与 River 状态快照物理隔离，支持显式 { root } 参数与 RIVER_ROOT 隔离测试。
 *   2. 规范化 SHA-256 哈希链：
 *      - GENESIS_HASH = '0'.repeat(64)
 *      - canonical = JSON.stringify([seq, op_id, conversation, target_type, target_id, fingerprint, deleted_at, prev_hash])
 *      - target_type 允许 'tributary' | 'message' | 'fact'
 *      - entry_hash = sha256(canonical)（64 位小写 hex），后继行 prev_hash 严格等于前一行 entry_hash。
 *   3. 跨进程串行追加：
 *      - 全程持有 withCrossProcessFileLock(paths.ledgerPath, ...)（复用 river-store.mjs 跨进程文件锁）。
 *      - 锁内严格顺序：verify -> 按 op_id 幂等查询 -> 分配 seq = last_seq + 1 ->
 *        计算 entry_hash -> open + write + sync (fsync) + close 追加整行（含 '\n'）->
 *        writeAtomicText 更新 checkpoint.json。
 *   4. 崩溃恢复与 fail-closed：
 *      - 末行半写 / 无换行 / 哈希断链 / JSON 损坏 / 序号回退 / checkpoint 存在但账本缺失或为空：
 *        严禁自动截断或重建空账本，一律抛出带可区分 code 的 fail-closed 阻断错误。
 *      - 唯一允许的前滚窗口：账本末行已完整落盘且整链哈希完好、仅 checkpoint.json 滞后恰好 +1
 *        （ledger.last_seq === checkpoint.last_seq + 1 且末行 prev_hash === checkpoint.last_hash；
 *        或首行 seq === 1 落盘后尚未生成 checkpoint.json）时，自动前滚补齐 checkpoint.json。
 */

import { createHash } from 'node:crypto';
import { lstat, open, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writeAtomicText } from './lib/atomic-text.mjs';
import { incomingLedgerId } from './lib/message-identity.mjs';
import { normalizeRiverFactKey } from './river-policy.mjs';
import { DEFAULT_RIVER_ROOT, resolveRiverRoot, withCrossProcessFileLock } from './river-store.mjs';

export const GOVERNANCE_DIR_NAME = 'memory-governance';
export const LEDGER_FILENAME = 'river-deletions.jsonl';
export const CHECKPOINT_FILENAME = 'river-deletions.checkpoint.json';

export const GENESIS_HASH = '0'.repeat(64);
export const TARGET_TYPES = Object.freeze(['tributary', 'message', 'fact']);

const TARGET_TYPE_SET = new Set(TARGET_TYPES);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const DELETION_INDEX_BRAND = Symbol.for('memory-river.deletionIndex');

const ENTRY_REQUIRED_KEYS = Object.freeze([
  'seq',
  'op_id',
  'conversation',
  'target_type',
  'target_id',
  'fingerprint',
  'deleted_at',
  'prev_hash',
  'entry_hash',
]);
const ENTRY_KEY_SET = new Set(ENTRY_REQUIRED_KEYS);

const CHECKPOINT_REQUIRED_KEYS = Object.freeze([
  'last_seq',
  'last_hash',
  'updated_at',
]);
const CHECKPOINT_KEY_SET = new Set(CHECKPOINT_REQUIRED_KEYS);

export const DELETION_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'DELETION_INVALID_INPUT',
  INVALID_QUERY: 'DELETION_INVALID_QUERY',
  INVALID_INDEX: 'DELETION_INVALID_INDEX',
  INVALID_FILE: 'DELETION_LEDGER_INVALID_FILE',
  LEDGER_MISSING: 'DELETION_LEDGER_MISSING',
  LEDGER_ROLLBACK: 'DELETION_LEDGER_ROLLBACK',
  INCOMPLETE_TAIL: 'DELETION_LEDGER_INCOMPLETE_TAIL',
  CORRUPT_JSON: 'DELETION_LEDGER_CORRUPT_JSON',
  INVALID_ENTRY: 'DELETION_LEDGER_INVALID_ENTRY',
  SEQ_GAP: 'DELETION_LEDGER_SEQ_GAP',
  DUPLICATE_OP_ID: 'DELETION_LEDGER_DUPLICATE_OP_ID',
  OP_ID_CONFLICT: 'OP_ID_CONFLICT',
  HASH_CHAIN_BROKEN: 'DELETION_LEDGER_HASH_CHAIN_BROKEN',
  HASH_MISMATCH: 'DELETION_LEDGER_HASH_MISMATCH',
  CHECKPOINT_MISSING: 'DELETION_CHECKPOINT_MISSING',
  CHECKPOINT_CORRUPT: 'DELETION_CHECKPOINT_CORRUPT',
  CHECKPOINT_HASH_MISMATCH: 'DELETION_CHECKPOINT_HASH_MISMATCH',
  CHECKPOINT_LAG_EXCEEDED: 'DELETION_CHECKPOINT_LAG_EXCEEDED',
  WRITE_FAILED: 'DELETION_LEDGER_WRITE_FAILED',
});

function createDeletionError(code, message, details = {}) {
  const err = new Error(`[river-deletions:${code}] ${message}`);
  err.code = code;
  err.failClosed = true;
  Object.assign(err, details);
  return err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyTrimmedString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidTimestampValue(value) {
  if (typeof value === 'string') {
    return value.trim().length > 0 && Number.isFinite(Date.parse(value));
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0;
  }
  return false;
}

function hasExactKeys(obj, requiredKeys, keySet) {
  const keys = Object.keys(obj);
  if (keys.length !== requiredKeys.length) return false;
  for (const key of keys) {
    if (!keySet.has(key)) return false;
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(obj, key)) return false;
  }
  return true;
}

async function safeLstat(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

function makeTargetKey(conversation, targetType, targetId) {
  return JSON.stringify([conversation, targetType, targetId]);
}

function makeFactKey(conversation, factKey) {
  return JSON.stringify([conversation, factKey]);
}

function makeTypedFingerprintKey(conversation, targetType, fingerprint) {
  return JSON.stringify([conversation, targetType, fingerprint]);
}

function makeConversationFingerprintKey(conversation, fingerprint) {
  return JSON.stringify([conversation, fingerprint]);
}

function messageIdAliases(id) {
  const s = String(id ?? '').trim();
  if (!s) return [];
  if (s.startsWith('in-') && s.length > 3) {
    return [s, s.slice(3)];
  }
  return [s, incomingLedgerId(s)];
}

/**
 * 解析独立删除排除账本及检查点路径。
 * 优先级：显式 options.root -> options.dataDir -> resolveRiverRoot() (RIVER_ROOT -> DEFAULT_RIVER_ROOT)。
 */
export function resolveDeletionPaths(options = {}) {
  const rawOverride = typeof options === 'string'
    ? options
    : (typeof options?.root === 'string' && options.root.trim()
        ? options.root
        : (typeof options?.dataDir === 'string' ? options.dataDir : ''));
  const explicit = rawOverride.trim();
  const resolvedRoot = resolve(explicit || resolveRiverRoot() || DEFAULT_RIVER_ROOT);
  const explicitGov = typeof options === 'object' && options !== null && typeof options.governanceDir === 'string'
    ? options.governanceDir.trim()
    : '';
  const governanceDir = explicitGov ? resolve(explicitGov) : join(resolvedRoot, GOVERNANCE_DIR_NAME);
  const ledgerPath = join(governanceDir, LEDGER_FILENAME);
  const checkpointPath = join(governanceDir, CHECKPOINT_FILENAME);
  return {
    root: resolvedRoot,
    governanceDir,
    ledgerPath,
    checkpointPath,
  };
}

/**
 * 规范化哈希载荷（固定数组序、无额外空格）。
 */
export function canonicalDeletionPayload({
  seq,
  op_id,
  conversation,
  target_type,
  target_id,
  fingerprint,
  deleted_at,
  prev_hash,
}) {
  return JSON.stringify([
    seq,
    op_id,
    conversation,
    target_type,
    target_id,
    fingerprint,
    deleted_at,
    prev_hash,
  ]);
}

/**
 * 计算单条删除账本记录的 SHA-256（64 位小写 hex）。
 */
export function computeDeletionEntryHash(entry) {
  return createHash('sha256')
    .update(canonicalDeletionPayload(entry), 'utf8')
    .digest('hex');
}

function validateCheckpointObject(parsed, checkpointPath) {
  if (!isPlainObject(parsed)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_CORRUPT,
      'checkpoint must be a JSON object',
      { checkpointPath },
    );
  }
  if (!hasExactKeys(parsed, CHECKPOINT_REQUIRED_KEYS, CHECKPOINT_KEY_SET)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_CORRUPT,
      'checkpoint must contain exact keys { last_seq, last_hash, updated_at }',
      { checkpointPath },
    );
  }
  const { last_seq, last_hash, updated_at } = parsed;
  if (!Number.isSafeInteger(last_seq) || last_seq < 0) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_CORRUPT,
      `invalid checkpoint last_seq: ${String(last_seq)}`,
      { checkpointPath },
    );
  }
  if (typeof last_hash !== 'string' || !SHA256_HEX_RE.test(last_hash)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_CORRUPT,
      'invalid checkpoint last_hash (expected 64-char lowercase hex)',
      { checkpointPath },
    );
  }
  if (last_seq === 0 && last_hash !== GENESIS_HASH) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_CORRUPT,
      'checkpoint with last_seq=0 must have GENESIS_HASH',
      { checkpointPath },
    );
  }
  if (!isValidTimestampValue(updated_at)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_CORRUPT,
      'invalid checkpoint updated_at timestamp',
      { checkpointPath },
    );
  }
  return { last_seq, last_hash, updated_at };
}

async function readAndValidateCheckpoint(checkpointPath) {
  const info = await safeLstat(checkpointPath);
  if (!info) return null;
  if (info.isSymbolicLink() || !info.isFile()) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_CORRUPT,
      'checkpoint path is not a regular file',
      { checkpointPath },
    );
  }
  let raw;
  try {
    const buf = await readFile(checkpointPath);
    raw = UTF8_FATAL_DECODER.decode(buf);
  } catch (err) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_CORRUPT,
      `failed to read checkpoint file: ${err?.message ?? err}`,
      { checkpointPath },
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_CORRUPT,
      `checkpoint JSON parse failed: ${err?.message ?? err}`,
      { checkpointPath },
    );
  }
  return validateCheckpointObject(parsed, checkpointPath);
}

function validateAndLinkEntry(parsed, expectedSeq, expectedPrevHash, seenOpIds, ledgerPath) {
  const line = expectedSeq;
  if (!isPlainObject(parsed)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_ENTRY,
      `line ${line}: ledger entry must be a JSON object`,
      { line, ledgerPath },
    );
  }
  if (!hasExactKeys(parsed, ENTRY_REQUIRED_KEYS, ENTRY_KEY_SET)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_ENTRY,
      `line ${line}: ledger entry keys mismatch`,
      { line, ledgerPath },
    );
  }

  const {
    seq,
    op_id,
    conversation,
    target_type,
    target_id,
    fingerprint,
    deleted_at,
    prev_hash,
    entry_hash,
  } = parsed;

  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_ENTRY,
      `line ${line}: invalid seq value`,
      { line, seq, expectedSeq, ledgerPath },
    );
  }
  if (seq !== expectedSeq) {
    throw createDeletionError(
      DELETION_ERROR_CODES.SEQ_GAP,
      `line ${line}: expected seq=${expectedSeq}, got seq=${seq}`,
      { line, seq, expectedSeq, ledgerPath },
    );
  }
  if (!isNonEmptyTrimmedString(op_id)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_ENTRY,
      `line ${line}: op_id must be a non-empty string`,
      { line, seq, ledgerPath },
    );
  }
  if (seenOpIds.has(op_id)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.DUPLICATE_OP_ID,
      `line ${line}: duplicate op_id detected (${op_id})`,
      { line, seq, op_id, ledgerPath },
    );
  }
  if (!isNonEmptyTrimmedString(conversation)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_ENTRY,
      `line ${line}: conversation must be a non-empty string`,
      { line, seq, ledgerPath },
    );
  }
  if (typeof target_type !== 'string' || !TARGET_TYPE_SET.has(target_type)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_ENTRY,
      `line ${line}: target_type must be 'tributary', 'message', or 'fact'`,
      { line, seq, target_type, ledgerPath },
    );
  }
  if (!isNonEmptyTrimmedString(target_id)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_ENTRY,
      `line ${line}: target_id must be a non-empty string`,
      { line, seq, ledgerPath },
    );
  }
  if (fingerprint !== null && typeof fingerprint !== 'string') {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_ENTRY,
      `line ${line}: fingerprint must be string or null`,
      { line, seq, ledgerPath },
    );
  }
  if (!isValidTimestampValue(deleted_at)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_ENTRY,
      `line ${line}: invalid deleted_at timestamp`,
      { line, seq, ledgerPath },
    );
  }
  if (typeof prev_hash !== 'string' || !SHA256_HEX_RE.test(prev_hash)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.HASH_CHAIN_BROKEN,
      `line ${line}: invalid prev_hash format`,
      { line, seq, ledgerPath },
    );
  }
  if (prev_hash !== expectedPrevHash) {
    throw createDeletionError(
      DELETION_ERROR_CODES.HASH_CHAIN_BROKEN,
      `line ${line}: prev_hash mismatch (broken hash chain)`,
      { line, seq, expectedPrevHash, actualPrevHash: prev_hash, ledgerPath },
    );
  }
  if (typeof entry_hash !== 'string' || !SHA256_HEX_RE.test(entry_hash)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.HASH_MISMATCH,
      `line ${line}: invalid entry_hash format`,
      { line, seq, ledgerPath },
    );
  }

  const normalized = {
    seq,
    op_id,
    conversation,
    target_type,
    target_id,
    fingerprint,
    deleted_at,
    prev_hash,
    entry_hash,
  };
  const expectedHash = computeDeletionEntryHash(normalized);
  if (entry_hash !== expectedHash) {
    throw createDeletionError(
      DELETION_ERROR_CODES.HASH_MISMATCH,
      `line ${line}: entry_hash verification failed`,
      { line, seq, expectedHash, actualHash: entry_hash, ledgerPath },
    );
  }

  seenOpIds.add(op_id);
  return normalized;
}

async function writeCheckpointAtomic(checkpointPath, lastSeq, lastHash) {
  const checkpoint = {
    last_seq: lastSeq,
    last_hash: lastHash,
    updated_at: new Date().toISOString(),
  };
  await writeAtomicText(checkpointPath, `${JSON.stringify(checkpoint, null, 2)}\n`);
  return checkpoint;
}

async function ensureGovernanceDirNotCorrupt(governanceDir) {
  const dirInfo = await safeLstat(governanceDir);
  if (!dirInfo) return null;
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_FILE,
      'memory-governance path is not a regular directory',
      { governanceDir },
    );
  }
  return dirInfo;
}

/**
 * 内部校验逻辑（调用方需已持有 ledgerPath 跨进程文件锁，或处于只读检查且确认存在）。
 */
async function verifyDeletionLedgerUnlocked(paths, { readOnly = false } = {}) {
  await ensureGovernanceDirNotCorrupt(paths.governanceDir);

  const checkpoint = await readAndValidateCheckpoint(paths.checkpointPath);
  const ledgerInfo = await safeLstat(paths.ledgerPath);

  if (!ledgerInfo) {
    if (checkpoint !== null) {
      throw createDeletionError(
        DELETION_ERROR_CODES.LEDGER_MISSING,
        `checkpoint exists at last_seq=${checkpoint.last_seq} but deletion ledger file is missing`,
        {
          ledgerPath: paths.ledgerPath,
          checkpointPath: paths.checkpointPath,
          checkpointLastSeq: checkpoint.last_seq,
        },
      );
    }
    return {
      ok: true,
      exists: false,
      last_seq: 0,
      last_hash: GENESIS_HASH,
      count: 0,
      rolledForward: false,
      checkpoint: null,
      entries: [],
      byOpId: new Map(),
      ...paths,
    };
  }

  if (ledgerInfo.isSymbolicLink() || !ledgerInfo.isFile()) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_FILE,
      'deletion ledger path is not a regular file',
      { ledgerPath: paths.ledgerPath },
    );
  }

  const buf = await readFile(paths.ledgerPath);
  if (buf.length === 0) {
    if (checkpoint !== null) {
      throw createDeletionError(
        DELETION_ERROR_CODES.LEDGER_ROLLBACK,
        `checkpoint exists at last_seq=${checkpoint.last_seq} but deletion ledger is empty`,
        {
          ledgerPath: paths.ledgerPath,
          checkpointPath: paths.checkpointPath,
          ledgerLastSeq: 0,
          checkpointLastSeq: checkpoint.last_seq,
        },
      );
    }
    return {
      ok: true,
      exists: true,
      last_seq: 0,
      last_hash: GENESIS_HASH,
      count: 0,
      rolledForward: false,
      checkpoint: null,
      entries: [],
      byOpId: new Map(),
      ...paths,
    };
  }

  // 末行必须以 '\n' 结尾；任何半写或缺少换行符立即 fail-closed，严禁截断。
  if (buf[buf.length - 1] !== 0x0a) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INCOMPLETE_TAIL,
      'deletion ledger tail is incomplete or missing trailing newline',
      { ledgerPath: paths.ledgerPath, byteLength: buf.length },
    );
  }

  let text;
  try {
    text = UTF8_FATAL_DECODER.decode(buf);
  } catch (err) {
    throw createDeletionError(
      DELETION_ERROR_CODES.CORRUPT_JSON,
      `deletion ledger contains invalid UTF-8 bytes: ${err?.message ?? err}`,
      { ledgerPath: paths.ledgerPath },
    );
  }

  const lines = text.slice(0, -1).split('\n');
  const entries = [];
  const byOpId = new Map();
  const seenOpIds = new Set();
  let expectedPrevHash = GENESIS_HASH;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i];
    if (rawLine.length === 0) {
      throw createDeletionError(
        DELETION_ERROR_CODES.CORRUPT_JSON,
        `line ${lineNum}: unexpected empty line in deletion ledger`,
        { line: lineNum, ledgerPath: paths.ledgerPath },
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(rawLine);
    } catch (err) {
      throw createDeletionError(
        DELETION_ERROR_CODES.CORRUPT_JSON,
        `line ${lineNum}: JSON parse failed: ${err?.message ?? err}`,
        { line: lineNum, ledgerPath: paths.ledgerPath },
      );
    }
    const entry = validateAndLinkEntry(parsed, lineNum, expectedPrevHash, seenOpIds, paths.ledgerPath);
    entries.push(entry);
    byOpId.set(entry.op_id, entry);
    expectedPrevHash = entry.entry_hash;
  }

  const ledgerLastSeq = entries.length;
  const ledgerLastHash = entries[ledgerLastSeq - 1].entry_hash;

  // 检查点一致性与唯一允许的 +1 前滚窗口
  if (checkpoint === null) {
    if (ledgerLastSeq === 1) {
      const nextCheckpoint = readOnly
        ? checkpoint
        : await writeCheckpointAtomic(paths.checkpointPath, ledgerLastSeq, ledgerLastHash);
      return {
        ok: true,
        exists: true,
        last_seq: ledgerLastSeq,
        last_hash: ledgerLastHash,
        count: ledgerLastSeq,
        rolledForward: !readOnly,
        previousCheckpoint: null,
        checkpoint: nextCheckpoint,
        entries,
        byOpId,
        ...paths,
      };
    }
    throw createDeletionError(
      DELETION_ERROR_CODES.CHECKPOINT_MISSING,
      `checkpoint file is missing while deletion ledger has ${ledgerLastSeq} entries`,
      {
        ledgerPath: paths.ledgerPath,
        checkpointPath: paths.checkpointPath,
        ledgerLastSeq,
      },
    );
  }

  if (ledgerLastSeq < checkpoint.last_seq) {
    throw createDeletionError(
      DELETION_ERROR_CODES.LEDGER_ROLLBACK,
      `deletion ledger rolled back: ledger.last_seq=${ledgerLastSeq} < checkpoint.last_seq=${checkpoint.last_seq}`,
      {
        ledgerPath: paths.ledgerPath,
        checkpointPath: paths.checkpointPath,
        ledgerLastSeq,
        checkpointLastSeq: checkpoint.last_seq,
      },
    );
  }

  if (ledgerLastSeq === checkpoint.last_seq) {
    if (ledgerLastHash !== checkpoint.last_hash) {
      throw createDeletionError(
        DELETION_ERROR_CODES.CHECKPOINT_HASH_MISMATCH,
        `checkpoint last_hash mismatch at seq=${ledgerLastSeq}`,
        {
          ledgerPath: paths.ledgerPath,
          checkpointPath: paths.checkpointPath,
          ledgerLastSeq,
          ledgerLastHash,
          checkpointLastHash: checkpoint.last_hash,
        },
      );
    }
    return {
      ok: true,
      exists: true,
      last_seq: ledgerLastSeq,
      last_hash: ledgerLastHash,
      count: ledgerLastSeq,
      rolledForward: false,
      checkpoint,
      entries,
      byOpId,
      ...paths,
    };
  }

  if (ledgerLastSeq === checkpoint.last_seq + 1) {
    const tailEntry = entries[ledgerLastSeq - 1];
    if (tailEntry.prev_hash !== checkpoint.last_hash) {
      throw createDeletionError(
        DELETION_ERROR_CODES.CHECKPOINT_HASH_MISMATCH,
        `cannot roll forward checkpoint: tail prev_hash does not match checkpoint.last_hash at seq=${checkpoint.last_seq}`,
        {
          ledgerPath: paths.ledgerPath,
          checkpointPath: paths.checkpointPath,
          ledgerLastSeq,
          checkpointLastSeq: checkpoint.last_seq,
          tailPrevHash: tailEntry.prev_hash,
          checkpointLastHash: checkpoint.last_hash,
        },
      );
    }
    const nextCheckpoint = readOnly
      ? checkpoint
      : await writeCheckpointAtomic(paths.checkpointPath, ledgerLastSeq, ledgerLastHash);
    return {
      ok: true,
      exists: true,
      last_seq: ledgerLastSeq,
      last_hash: ledgerLastHash,
      count: ledgerLastSeq,
      rolledForward: !readOnly,
      previousCheckpoint: checkpoint,
      checkpoint: nextCheckpoint,
      entries,
      byOpId,
      ...paths,
    };
  }

  throw createDeletionError(
    DELETION_ERROR_CODES.CHECKPOINT_LAG_EXCEEDED,
    `checkpoint lags ledger by more than 1 entry (ledger.last_seq=${ledgerLastSeq}, checkpoint.last_seq=${checkpoint.last_seq})`,
    {
      ledgerPath: paths.ledgerPath,
      checkpointPath: paths.checkpointPath,
      ledgerLastSeq,
      checkpointLastSeq: checkpoint.last_seq,
    },
  );
}

/**
 * 校验删除排除账本与检查点完整性。
 * - 若账本与检查点均不存在，返回健康空状态，不创建目录或锁文件。
 * - 否则在跨进程文件锁内完成全链哈希校验，并在唯一允许的 +1 崩溃窗口自动前滚检查点。
 * - 任何损坏、断链、半写或回退一律 fail-closed 抛错。
 */
export async function verifyDeletionLedger(options = {}) {
  const paths = resolveDeletionPaths(options);
  await ensureGovernanceDirNotCorrupt(paths.governanceDir);

  const [ledgerInfo, checkpointInfo] = await Promise.all([
    safeLstat(paths.ledgerPath),
    safeLstat(paths.checkpointPath),
  ]);

  if (!ledgerInfo && !checkpointInfo) {
    return {
      ok: true,
      exists: false,
      last_seq: 0,
      last_hash: GENESIS_HASH,
      count: 0,
      rolledForward: false,
      checkpoint: null,
      entries: [],
      ...paths,
    };
  }

  const verified = options?.readOnly === true
    ? await verifyDeletionLedgerUnlocked(paths, { readOnly: true })
    : await withCrossProcessFileLock(paths.ledgerPath, () => verifyDeletionLedgerUnlocked(paths));
  const { byOpId: _internal, ...publicResult } = verified;
  return {
    ...publicResult,
    entries: verified.entries.map((entry) => ({ ...entry })),
  };
}

function normalizeAppendInput(input) {
  if (!isPlainObject(input)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_INPUT,
      'appendDeletion input must be an object',
    );
  }
  const op_id = typeof input.op_id === 'string' ? input.op_id.trim() : '';
  if (!op_id) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_INPUT,
      'op_id must be a non-empty string',
    );
  }
  const conversation = typeof input.conversation === 'string' ? input.conversation.trim() : '';
  if (!conversation) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_INPUT,
      'conversation must be a non-empty string',
    );
  }
  const target_type = input.target_type;
  if (typeof target_type !== 'string' || !TARGET_TYPE_SET.has(target_type)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_INPUT,
      `target_type must be 'tributary', 'message', or 'fact'`,
      { target_type },
    );
  }
  const rawTargetId = typeof input.target_id === 'string' ? input.target_id.trim() : '';
  const target_id = target_type === 'fact' ? normalizeRiverFactKey(rawTargetId) : rawTargetId;
  if (!target_id) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_INPUT,
      'target_id must be a non-empty string',
    );
  }
  let fingerprint;
  if (input.fingerprint === undefined || input.fingerprint === null) {
    fingerprint = null;
  } else if (typeof input.fingerprint === 'string') {
    fingerprint = input.fingerprint;
  } else {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_INPUT,
      'fingerprint must be a string, null, or undefined',
    );
  }

  let deleted_at;
  if (input.deleted_at === undefined) {
    deleted_at = new Date().toISOString();
  } else if (isValidTimestampValue(input.deleted_at)) {
    deleted_at = input.deleted_at;
  } else {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_INPUT,
      'deleted_at must be a valid timestamp string or non-negative safe integer',
    );
  }

  return {
    op_id,
    conversation,
    target_type,
    target_id,
    fingerprint,
    deleted_at,
  };
}

async function appendLineDurable(ledgerPath, entry) {
  const payload = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
  const handle = await open(ledgerPath, 'a');
  try {
    let offset = 0;
    while (offset < payload.length) {
      const { bytesWritten } = await handle.write(payload, offset, payload.length - offset);
      if (bytesWritten <= 0) {
        throw createDeletionError(
          DELETION_ERROR_CODES.WRITE_FAILED,
          `short write while appending deletion entry seq=${entry.seq}`,
          { seq: entry.seq, ledgerPath },
        );
      }
      offset += bytesWritten;
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * 在跨进程锁保护下追加删除排除记录。
 * 顺序：校验账本 -> op_id 幂等查询 -> 分配递增 seq -> 计算哈希 ->
 *       open + write + sync (fsync) + close 追加整行 -> writeAtomicText 更新 checkpoint.json。
 */
export async function appendDeletion(input, options = {}) {
  const normalized = normalizeAppendInput(input);
  const pathOptions = typeof options === 'string'
    ? { root: options }
    : {
        root: options?.root ?? input?.root,
        dataDir: options?.dataDir ?? input?.dataDir,
        governanceDir: options?.governanceDir ?? input?.governanceDir,
      };
  const paths = resolveDeletionPaths(pathOptions);
  await ensureGovernanceDirNotCorrupt(paths.governanceDir);

  return withCrossProcessFileLock(paths.ledgerPath, async () => {
    const state = await verifyDeletionLedgerUnlocked(paths);

    const existing = state.byOpId.get(normalized.op_id);
    if (existing) {
      const matchesExisting = existing.conversation === normalized.conversation
        && existing.target_type === normalized.target_type
        && existing.target_id === normalized.target_id
        && existing.fingerprint === normalized.fingerprint;
      if (!matchesExisting) {
        throw createDeletionError(
          DELETION_ERROR_CODES.OP_ID_CONFLICT,
          `op_id conflict for ${normalized.op_id}: existing target or fingerprint does not match incoming request`,
          {
            op_id: normalized.op_id,
            existing: {
              conversation: existing.conversation,
              target_type: existing.target_type,
              target_id: existing.target_id,
              fingerprint: existing.fingerprint,
            },
            incoming: {
              conversation: normalized.conversation,
              target_type: normalized.target_type,
              target_id: normalized.target_id,
              fingerprint: normalized.fingerprint,
            },
            ledgerPath: paths.ledgerPath,
          },
        );
      }
      return { ...existing };
    }

    const seq = state.last_seq + 1;
    const prev_hash = state.last_hash;
    const baseEntry = {
      seq,
      op_id: normalized.op_id,
      conversation: normalized.conversation,
      target_type: normalized.target_type,
      target_id: normalized.target_id,
      fingerprint: normalized.fingerprint,
      deleted_at: normalized.deleted_at,
      prev_hash,
    };
    const entry_hash = computeDeletionEntryHash(baseEntry);
    const entry = {
      ...baseEntry,
      entry_hash,
    };

    await appendLineDurable(paths.ledgerPath, entry);
    await writeCheckpointAtomic(paths.checkpointPath, entry.seq, entry.entry_hash);

    return { ...entry };
  });
}

function isDeletionIndexObject(value) {
  return Boolean(value && typeof value === 'object' && value[DELETION_INDEX_BRAND] === true);
}

function isDeletedInIndex(index, query) {
  if (!isPlainObject(query)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_QUERY,
      'isDeleted query must be an object',
    );
  }
  const conversation = typeof query.conversation === 'string' ? query.conversation.trim() : '';
  if (!conversation) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_QUERY,
      'isDeleted query requires a non-empty conversation',
    );
  }

  let targetType = null;
  if (query.target_type !== undefined && query.target_type !== null) {
    if (typeof query.target_type !== 'string' || !TARGET_TYPE_SET.has(query.target_type)) {
      throw createDeletionError(
        DELETION_ERROR_CODES.INVALID_QUERY,
        `isDeleted target_type must be 'tributary', 'message', or 'fact'`,
        { target_type: query.target_type },
      );
    }
    targetType = query.target_type;
  }

  const targetId = typeof query.target_id === 'string' ? query.target_id.trim() : '';
  if (query.target_id !== undefined && query.target_id !== null && typeof query.target_id !== 'string') {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_QUERY,
      'isDeleted target_id must be a string when provided',
    );
  }
  if (targetId && !targetType) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_QUERY,
      'isDeleted requires target_type when querying by target_id',
    );
  }

  const rawFactKey = query.fact_key ?? query.factKey;
  if (rawFactKey !== undefined && rawFactKey !== null && typeof rawFactKey !== 'string') {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_QUERY,
      'isDeleted fact_key must be a string when provided',
    );
  }
  const factKey = typeof rawFactKey === 'string' ? normalizeRiverFactKey(rawFactKey) : '';

  let fingerprint = '';
  if (query.fingerprint !== undefined && query.fingerprint !== null) {
    if (typeof query.fingerprint !== 'string') {
      throw createDeletionError(
        DELETION_ERROR_CODES.INVALID_QUERY,
        'isDeleted fingerprint must be a string when provided',
      );
    }
    fingerprint = query.fingerprint;
  }

  if (targetType && targetId) {
    if (index.byTargetKey.has(makeTargetKey(conversation, targetType, targetId))) {
      return true;
    }
    if (targetType === 'fact') {
      const normalizedId = normalizeRiverFactKey(targetId);
      if (normalizedId && index.byFactKey.has(makeFactKey(conversation, normalizedId))) {
        return true;
      }
    }
  }

  if (factKey && (!targetType || targetType === 'fact')) {
    if (index.byFactKey.has(makeFactKey(conversation, factKey))) {
      return true;
    }
  }

  if (fingerprint.length > 0) {
    if (targetType) {
      if (index.byTypedFingerprint.has(makeTypedFingerprintKey(conversation, targetType, fingerprint))) {
        return true;
      }
    } else if (index.byConversationFingerprint.has(makeConversationFingerprintKey(conversation, fingerprint))) {
      return true;
    }
  }

  return false;
}

/**
 * 校验并加载删除排除内存索引（任何账本损坏一律 fail-closed 抛错）。
 */
export async function loadDeletionIndex(options = {}) {
  const verified = await verifyDeletionLedger(options);
  const byOpId = new Map();
  const byTargetKey = new Map();
  const byFactKey = new Map();
  const byTypedFingerprint = new Map();
  const byConversationFingerprint = new Map();

  const entries = verified.entries.map((entry) => {
    const frozen = Object.freeze({ ...entry });
    byOpId.set(frozen.op_id, frozen);
    byTargetKey.set(makeTargetKey(frozen.conversation, frozen.target_type, frozen.target_id), frozen);
    if (frozen.target_type === 'fact') {
      const normalizedFact = normalizeRiverFactKey(frozen.target_id);
      if (normalizedFact) {
        byFactKey.set(makeFactKey(frozen.conversation, normalizedFact), frozen);
      }
    }
    if (typeof frozen.fingerprint === 'string' && frozen.fingerprint.length > 0) {
      byTypedFingerprint.set(
        makeTypedFingerprintKey(frozen.conversation, frozen.target_type, frozen.fingerprint),
        frozen,
      );
      byConversationFingerprint.set(
        makeConversationFingerprintKey(frozen.conversation, frozen.fingerprint),
        frozen,
      );
    }
    return frozen;
  });

  const index = {
    [DELETION_INDEX_BRAND]: true,
    root: verified.root,
    governanceDir: verified.governanceDir,
    ledgerPath: verified.ledgerPath,
    checkpointPath: verified.checkpointPath,
    last_seq: verified.last_seq,
    last_hash: verified.last_hash,
    count: verified.count,
    exists: verified.exists,
    rolledForward: verified.rolledForward,
    checkpoint: verified.checkpoint ? Object.freeze({ ...verified.checkpoint }) : null,
    entries,
    byOpId,
    byTargetKey,
    byFactKey,
    byTypedFingerprint,
    byConversationFingerprint,
    isDeleted(query) {
      return isDeletedInIndex(index, query);
    },
  };

  return index;
}

/**
 * 按会话 + 目标查询是否已被删除排除。
 * - 传入预加载索引：`isDeleted(index, query)` 或 `isDeleted(query, index)` -> 同步返回 boolean。
 * - 不传索引：`await isDeleted(query)` 或 `await isDeleted(query, { root })` ->
 *   自动调用 loadDeletionIndex()（含 fail-closed 校验）并异步返回 Promise<boolean>。
 */
export function isDeleted(first, second) {
  if (isDeletionIndexObject(first)) {
    return isDeletedInIndex(first, second);
  }
  if (isDeletionIndexObject(second)) {
    return isDeletedInIndex(second, first);
  }
  if (arguments.length >= 2 && (first === null || first === undefined || second === null)) {
    throw createDeletionError(
      DELETION_ERROR_CODES.INVALID_INDEX,
      'isDeleted received an invalid deletion index',
    );
  }

  const query = first;
  const options = arguments.length >= 2 ? second : undefined;
  const pathOptions = typeof options === 'string'
    ? { root: options }
    : {
        root: options?.root ?? query?.root,
        dataDir: options?.dataDir ?? query?.dataDir,
        governanceDir: options?.governanceDir ?? query?.governanceDir,
      };

  return (async () => {
    const index = await loadDeletionIndex(pathOptions);
    return isDeletedInIndex(index, query);
  })();
}

/**
 * 判断单条消息是否在删除账本中（支持 in- 前缀双向别名、sourceKey 与 fingerprint）。
 */
export function isMessageDeleted(index, { conversation, messageId, sourceKey, fingerprint } = {}) {
  if (!index || !index.count) return false;
  const conv = String(conversation ?? '').trim();
  if (!conv) return false;

  for (const alias of messageIdAliases(messageId)) {
    if (isDeletedInIndex(index, { conversation: conv, target_type: 'message', target_id: alias })) {
      return true;
    }
  }

  const cleanSourceKey = typeof sourceKey === 'string' ? sourceKey.trim() : '';
  if (cleanSourceKey && isDeletedInIndex(index, { conversation: conv, target_type: 'message', target_id: cleanSourceKey })) {
    return true;
  }

  if (typeof fingerprint === 'string' && fingerprint.length > 0) {
    if (isDeletedInIndex(index, { conversation: conv, target_type: 'message', fingerprint })) {
      return true;
    }
  }

  return false;
}

/**
 * 判断单条支流（或冷档案记录）是否在删除账本中：
 * 检查 tributary.id、fact_key/factKey、fingerprint/fact_fingerprint、以及关联源消息 ID/key。
 */
export function isTributaryDeleted(index, tributary, { conversation } = {}) {
  if (!index || !index.count || !tributary || typeof tributary !== 'object') return false;
  const conv = String(conversation ?? tributary.conversation ?? '').trim();
  if (!conv) return false;

  const id = typeof tributary.id === 'string' ? tributary.id.trim() : '';
  if (id && isDeletedInIndex(index, { conversation: conv, target_type: 'tributary', target_id: id })) {
    return true;
  }

  const factKey = tributary.fact_key ?? tributary.factKey;
  if (typeof factKey === 'string' && factKey.trim()) {
    if (isDeletedInIndex(index, { conversation: conv, target_type: 'fact', target_id: factKey })) {
      return true;
    }
  }

  for (const fp of [tributary.fingerprint, tributary.fact_fingerprint]) {
    if (typeof fp === 'string' && fp.length > 0) {
      if (isDeletedInIndex(index, { conversation: conv, fingerprint: fp })) {
        return true;
      }
    }
  }

  const sourceIds = [];
  if (Array.isArray(tributary.source_message_ids)) {
    sourceIds.push(...tributary.source_message_ids);
  }
  for (const candidate of [tributary.source_message_id, tributary.source_id]) {
    if (candidate) sourceIds.push(candidate);
  }
  for (const sourceId of sourceIds) {
    if (isMessageDeleted(index, { conversation: conv, messageId: sourceId })) {
      return true;
    }
  }

  const sourceKey = tributary.source_key ?? tributary.source_message_key;
  if (typeof sourceKey === 'string' && sourceKey.trim()) {
    if (isMessageDeleted(index, { conversation: conv, sourceKey })) {
      return true;
    }
  }

  return false;
}

/**
 * 在删除账本跨进程文件锁内读取最新删除索引并执行回调，避免删除写入与侧车统计/审计并发交错。
 * 若 governanceDir 尚未创建且处于只读模式，则在确认根目录存在后返回空索引而不创建空目录。
 */
export async function withDeletionLedgerLock(options, fn) {
  const opts = typeof options === 'function' ? {} : (options ?? {});
  const callback = typeof options === 'function' ? options : fn;
  if (typeof callback !== 'function') {
    throw createDeletionError(DELETION_ERROR_CODES.INVALID_INPUT, 'withDeletionLedgerLock requires a callback function');
  }
  const paths = resolveDeletionPaths(opts);
  const readOnly = opts.readOnly !== false;
  const repair = Symbol('checkpoint repair');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let dirStat = null;
    try {
      dirStat = await lstat(paths.governanceDir);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      await loadDeletionIndex({ ...opts, readOnly: true });
    }
    if (!dirStat) {
      // Governance dir does not exist yet: verify root exists so missing sandboxes still surface ENOENT,
      // and avoid creating empty governance dirs on read-only checks.
      const rootStat = await lstat(paths.root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        await loadDeletionIndex({ ...opts, readOnly: true });
      }
      const index = await loadDeletionIndex({ ...opts, readOnly: true });
      return callback(index);
    }

    const result = await withCrossProcessFileLock(paths.ledgerPath, async () => {
      const index = await loadDeletionIndex({ ...opts, readOnly: true });
      if (!readOnly && index.last_seq > (index.checkpoint?.last_seq ?? 0)) return repair;
      return callback(index);
    }, {
      createParent: false,
      staleMs: opts.staleMs,
      timeoutMs: opts.timeoutMs,
    });
    if (result !== repair) return result;
    await loadDeletionIndex({ ...opts, readOnly: false });
  }

  throw createDeletionError(
    DELETION_ERROR_CODES.WRITE_FAILED,
    'Deletion ledger changed repeatedly during verification',
  );
}

export default {
  GOVERNANCE_DIR_NAME,
  LEDGER_FILENAME,
  CHECKPOINT_FILENAME,
  GENESIS_HASH,
  TARGET_TYPES,
  DELETION_ERROR_CODES,
  resolveDeletionPaths,
  canonicalDeletionPayload,
  computeDeletionEntryHash,
  verifyDeletionLedger,
  appendDeletion,
  loadDeletionIndex,
  withDeletionLedgerLock,
  isDeleted,
  isMessageDeleted,
  isTributaryDeleted,
};
