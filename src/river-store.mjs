/**
 * 记忆长河 V0.2 · 外挂支流状态账本（隔离沙盒 + 影子模式 · 安全加固版）
 *
 * 护栏与 V0.2 加固项：
 *   1. 完全独立于现有 mem4 生产账本，不读写 ./data 正式目录。
 *   2. 根目录由环境变量 RIVER_ROOT 指定；未设置时默认指向系统临时目录下的沙盒文件夹。
 *   3. 坏行 Fail-Closed：readStateMap 遇到任何无法解析或缺少 id 的损坏 JSON 行时立即抛错熔断，
 *      严禁静默跳过后覆盖写盘销毁故障现场。
 *   4. 封死状态机后门 + 保留未知扩展字段：
 *      - upsertTributary 仅允许在新建时设置初始 flow_state；对已有支流传入不同 flow_state 直接抛错拒绝。
 *      - 完整保留记录上的未知扩展字段（如 evidence_spans 等），二次 upsert 绝不静默丢弃。
 *   5. 受控重开 reopenTributary：仅允许从 'damped' 恢复为 'active'，强制要求非空 reason，
 *      并在 state_history 中追加 { from, to, reason, operator, evidence, at } 审计轨迹。
 *   6. 单轮原子批量提交 applyTurnDecisions：在单次 enqueueWrite 事务内完成整轮「先截流、再唤醒」
 *      的全量内存校验与一次性原子落盘，并支持 turnKey 幂等防重。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { writeAtomicText } from './lib/atomic-text.mjs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { toMs } from './lib/time-anchor.mjs';
import { enforceImmuneLimits, isActiveTributary, isTributaryExpired, normalizeRiverFactKey, resolveImmuneLimits } from './river-policy.mjs';

export const FLOW_STATES = Object.freeze(['active', 'damped', 'merged']);
const FLOW_STATE_SET = new Set(FLOW_STATES);

export const DEFAULT_RIVER_ROOT = join(tmpdir(), 'memory-river-sandbox');

/**
 * 进程内按 statePath 分桶的串行写队列。
 */
const writeQueues = new Map();

export function writeQueueKey(filePath, platform = process.platform) {
  const resolved = resolve(String(filePath));
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function waitForPendingWrite(filePath) {
  return writeQueues.get(writeQueueKey(filePath));
}

export const DEFAULT_LOCK_STALE_MS = 30_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function isTransientLockFsError(err) {
  return err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES';
}

async function readLockInfo(lockPath) {
  let raw;
  let st;
  try {
    [raw, st] = await Promise.all([
      readFile(lockPath, 'utf8'),
      stat(lockPath),
    ]);
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, readable: false, info: null, st: null };
    return { exists: true, readable: false, info: null, st: null };
  }
  let info = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) info = parsed;
    } catch { info = null; }
  }
  return { exists: true, readable: true, info, st };
}

async function inspectLockStaleness(lockPath, staleMs) {
  const meta = await readLockInfo(lockPath);
  if (!meta.exists || !meta.readable) return { stale: false, token: '' };

  const nowMs = Date.now();
  const lockPid = Number(meta.info?.pid);
  const lockToken = String(meta.info?.token ?? '');

  // 持有 PID 仍存活时禁止仅凭年龄抢占活锁
  if (Number.isInteger(lockPid) && lockPid > 0) {
    if (lockPid === process.pid || isProcessAlive(lockPid)) {
      return { stale: false, token: lockToken };
    }
    return { stale: true, token: lockToken };
  }

  // 仅当锁元数据损坏/缺失 PID 且文件超过陈旧阈值时才视为陈旧锁
  const expiredByMtime = meta.st && Number.isFinite(meta.st.mtimeMs) && (nowMs - meta.st.mtimeMs >= staleMs);
  return { stale: Boolean(expiredByMtime), token: lockToken };
}

const pendingLockCleanups = new Map(); // lockPath -> token
let pendingCleanupTimer = null;

function schedulePendingLockCleanup(lockPath, token) {
  pendingLockCleanups.set(lockPath, token);
  if (pendingCleanupTimer) return;
  pendingCleanupTimer = setTimeout(async () => {
    pendingCleanupTimer = null;
    for (const [path, ownedToken] of [...pendingLockCleanups.entries()]) {
      const meta = await readLockInfo(path);
      if (!meta.exists || (meta.readable && meta.info?.token !== ownedToken)) {
        pendingLockCleanups.delete(path);
        continue;
      }
      if (meta.readable && meta.info?.token === ownedToken) {
        try {
          await rm(path, { force: true });
          pendingLockCleanups.delete(path);
        } catch { /* retry next tick */ }
      }
    }
    if (pendingLockCleanups.size > 0) {
      schedulePendingLockCleanup([...pendingLockCleanups.keys()][0], [...pendingLockCleanups.values()][0]);
    }
  }, 500);
  pendingCleanupTimer.unref?.();
}

async function tryClearStaleLock(lockPath, staleMs) {
  const firstCheck = await inspectLockStaleness(lockPath, staleMs);
  if (!firstCheck.stale) return false;
  // 先用原子 .reap 串行化所有回收者，再在二次核验后用原子 rename 抢占陈旧锁，
  // 彻底杜绝「两个回收者同时判定陈旧后第二个误删/误移胜出者新锁」的 TOCTOU 竞态。
  const reapPath = `${lockPath}.reap`;
  const reapToken = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  let reapHandle = null;
  try {
    reapHandle = await open(reapPath, 'wx');
    try {
      await reapHandle.writeFile(JSON.stringify({ pid: process.pid, token: reapToken, at: Date.now() }), 'utf8');
    } catch (writeErr) {
      await reapHandle.close().catch(() => {});
      await rm(reapPath, { force: true }).catch(() => {});
      throw writeErr;
    }
    await reapHandle.close().catch(() => {});
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const reapCheck = await inspectLockStaleness(reapPath, staleMs);
      if (reapCheck.stale) {
        const reapClaim = `${reapPath}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
        try {
          await rename(reapPath, reapClaim);
          await rm(reapClaim, { force: true }).catch(() => {});
        } catch { /* another reaper won */ }
      }
    }
    return false;
  }
  try {
    const secondCheck = await inspectLockStaleness(lockPath, staleMs);
    if (!secondCheck.stale || (firstCheck.token && secondCheck.token !== firstCheck.token)) {
      return false;
    }
    const claimPath = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      await rename(lockPath, claimPath);
    } catch {
      return false;
    }
    await rm(claimPath, { force: true }).catch(() => {});
    return true;
  } finally {
    const curReap = await readLockInfo(reapPath);
    if (curReap.exists && curReap.readable && curReap.info?.token === reapToken) {
      await rm(reapPath, { force: true }).catch(() => {});
    }
  }
}

/**
 * Windows 兼容跨进程文件锁：使用 open(lockPath, 'wx') 原子抢锁，写入 pid+token+时间戳，
 * 支持 EEXIST 与 Windows 瞬态 EPERM/EBUSY 退避重试、原子 rename 接管陈旧锁（活 PID 永不抢占）与严格按 token 释放。
 */
export async function withCrossProcessFileLock(
  filePath,
  task,
  {
    staleMs = DEFAULT_LOCK_STALE_MS,
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    retryMinMs = 12,
    retryMaxMs = 50,
    createParent = true,
  } = {},
) {
  const lockPath = `${resolve(String(filePath))}.lock`;
  const token = `${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}`;
  if (createParent) await mkdir(dirname(lockPath), { recursive: true });

  const deadline = Date.now() + Math.max(100, Number(timeoutMs) || DEFAULT_LOCK_TIMEOUT_MS);
  const effectiveStaleMs = Math.max(100, Number(staleMs) || DEFAULT_LOCK_STALE_MS);
  let acquired = false;

  while (!acquired) {
    let createdOwnLock = false;
    try {
      const fh = await open(lockPath, 'wx');
      createdOwnLock = true;
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf8');
      } catch (writeErr) {
        await fh.close().catch(() => {});
        await rm(lockPath, { force: true }).catch(() => {});
        throw writeErr;
      }
      await fh.close().catch(() => {});
      acquired = true;
    } catch (err) {
      if (!createdOwnLock && err?.code === 'EEXIST') {
        const cleared = await tryClearStaleLock(lockPath, effectiveStaleMs);
        if (cleared && Date.now() < deadline) continue;
      } else if (!isTransientLockFsError(err)) {
        throw err;
      }
      if (Date.now() >= deadline) {
        const timeoutErr = new Error(`cross_process_lock_timeout: ${lockPath}`);
        timeoutErr.code = 'LOCK_TIMEOUT';
        throw timeoutErr;
      }
      const jitter = retryMinMs + Math.floor(Math.random() * Math.max(1, retryMaxMs - retryMinMs));
      await new Promise((r) => setTimeout(r, jitter));
    }
  }

  try {
    return await task();
  } finally {
    // 严格校验所有权 token 后才允许删除；读取失败时不盲删；耗尽重试时记告警并登记可恢复清理
    let released = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const meta = await readLockInfo(lockPath);
      if (!meta.exists) {
        released = true;
        break;
      }
      if (!meta.readable) {
        await new Promise((r) => setTimeout(r, 15));
        continue;
      }
      if (meta.info?.token !== token) {
        released = true;
        break;
      }
      try {
        await rm(lockPath, { force: true });
        released = true;
        break;
      } catch (err) {
        if (!isTransientLockFsError(err)) break;
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    if (!released) {
      console.warn(`[river-store] lock release deferred due to transient fs error: ${lockPath}`);
      schedulePendingLockCleanup(lockPath, token);
    }
  }
}

export function enqueueWrite(filePath, task, lockOptions) {
  const key = writeQueueKey(filePath);
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.then(() => withCrossProcessFileLock(filePath, task, lockOptions));
  const tail = next.catch(() => {}).finally(() => {
    if (writeQueues.get(key) === tail) {
      writeQueues.delete(key);
    }
  });
  writeQueues.set(key, tail);
  return next;
}

/** 解析账本根目录：显式参数 > RIVER_ROOT > 系统临时目录沙盒。 */
export function resolveRiverRoot(root) {
  if (root && String(root).trim()) return String(root).trim();
  const envRoot = String(process.env.RIVER_ROOT ?? '').trim();
  return envRoot || DEFAULT_RIVER_ROOT;
}

function assertFlowState(state) {
  if (!FLOW_STATE_SET.has(state)) {
    throw new RangeError(`无效的 flow_state: ${String(state)}（仅允许 ${FLOW_STATES.join(' | ')}）`);
  }
  return state;
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  const seen = new Set();
  for (const t of tags) {
    const s = String(t ?? '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function toFiniteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 读取 river-state.jsonl 并按 id 聚合最新快照。
 * V0.2 Fail-Closed：遇到损坏 JSON 行或非法记录立即抛错（含行号与原始内容片段），阻断任何后续写盘覆盖。
 */
async function readStateMap(filePath) {
  let text = '';
  try {
    text = await readFile(filePath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return new Map();
    throw e;
  }
  const map = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const s = lines[i].trim();
    if (!s) continue;
    const lineNo = i + 1;
    let row;
    try {
      row = JSON.parse(s);
    } catch (err) {
      throw new Error(
        `river-state.jsonl 第 ${lineNo} 行 JSON 解析失败（Fail-Closed 熔断，禁止覆盖写盘）: ${s.slice(0, 120)} (${err.message})`,
      );
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(
        `river-state.jsonl 第 ${lineNo} 行不是合法 JSON 对象（Fail-Closed 熔断）: ${s.slice(0, 120)}`,
      );
    }
    const id = String(row.id ?? '').trim();
    if (!id) {
      throw new Error(
        `river-state.jsonl 第 ${lineNo} 行缺少有效 id 字段（Fail-Closed 熔断）: ${s.slice(0, 120)}`,
      );
    }
    map.set(id, row);
  }
  return map;
}

async function writeStateMap(filePath, map) {
  const lines = [];
  for (const record of map.values()) {
    lines.push(JSON.stringify(record));
  }
  const body = lines.length ? `${lines.join('\n')}\n` : '';
  await writeAtomicText(filePath, body);
}

function appendStateHistory(prevHistory, event) {
  const list = Array.isArray(prevHistory) ? [...prevHistory] : [];
  list.push(event);
  return list;
}

/**
 * 判断 child 是否可以作为 parent 的已核验后续结果（关联两条独立来源的活跃支流，不取代原事实）。
 */
export function validRiverFollowUp(parent, child, nowMs = Date.now()) {
  const source = (row) => String(row?.source_message_id || row?.source_message_key || '').trim();
  const parentAt = toMs(parent?.occurred_at);
  const childAt = toMs(child?.occurred_at);
  return Boolean(
    parent && child && parent.id !== child.id
    && parent.conversation && parent.conversation === child.conversation
    && isActiveTributary(parent, nowMs) && isActiveTributary(child, nowMs)
    && Number.isFinite(parentAt) && Number.isFinite(childAt)
    && parentAt < childAt && childAt <= nowMs
    && source(parent) && source(child) && source(parent) !== source(child)
    && !(parent.source_message_key && parent.source_message_key === child.source_message_key),
  );
}

export function createRiverStore({ root, immuneLimits } = {}) {
  const getRoot = () => resolveRiverRoot(root);
  const statePath = () => join(getRoot(), 'river-state.jsonl');
  const getImmuneLimits = () => immuneLimits ?? resolveImmuneLimits();

  /** 读取单条支流快照。 */
  async function getTributary(id) {
    const key = String(id ?? '').trim();
    if (!key) return null;
    const map = await readStateMap(statePath());
    return map.get(key) ?? null;
  }

  /** 读取全部支流最新快照。 */
  async function listAllTributaries() {
    const map = await readStateMap(statePath());
    return [...map.values()];
  }

  function buildTributaryRecord(entry, map) {
    const id = String(entry?.id ?? '').trim();
    if (!id) throw new Error('upsertTributary: 缺少有效的 id');
    if (entry.flow_state !== undefined) assertFlowState(entry.flow_state);
    const prev = map.get(id) ?? null;
    const now = entry.updated_at ?? Date.now();

    if (prev && entry.flow_state !== undefined && entry.flow_state !== prev.flow_state) {
      throw new Error(
        `upsertTributary: 禁止通过 upsert 直接篡改已有支流 ${id} 的 flow_state (${prev.flow_state} -> ${entry.flow_state})，请调用专用状态流转接口`,
      );
    }

    const conversation = String(entry.conversation ?? '').trim();
    if (prev && entry.conversation !== undefined &&
        conversation !== String(prev.conversation ?? '').trim()) {
      throw new Error("upsertTributary: 禁止更改已有支流的 conversation (" + id + ")");
    }

    if (prev?.flow_state === 'merged' && entry.merged_into !== undefined && entry.merged_into !== prev.merged_into) {
      throw new Error('upsertTributary: 禁止更改已合流的目标');
    }

    const nextFlowState = prev
      ? prev.flow_state
      : (entry.flow_state !== undefined ? assertFlowState(entry.flow_state) : 'active');

    // occurred_at 一旦落盘即不可覆盖
    const anchoredOccurredAt = prev && prev.occurred_at !== undefined && prev.occurred_at !== null
      ? prev.occurred_at
      : (entry.occurred_at ?? now);

    // 保留已有未知扩展字段与本次新增的扩展字段
    return {
      ...(prev ?? {}),
      ...entry,
      id,
      conversation: prev ? (prev.conversation ?? '') : conversation,
      ...(entry.fact_key !== undefined ? { fact_key: normalizeRiverFactKey(entry.fact_key) } : {}),
      tags: entry.tags !== undefined
        ? normalizeTags(entry.tags)
        : (prev?.tags ?? []),
      occurred_at: anchoredOccurredAt,
      last_recalled_at: entry.last_recalled_at !== undefined
        ? entry.last_recalled_at
        : (prev?.last_recalled_at ?? null),
      emotion_peak: entry.emotion_peak !== undefined
        ? toFiniteNumber(entry.emotion_peak, prev?.emotion_peak ?? 0)
        : (prev?.emotion_peak ?? 0),
      importance: entry.importance !== undefined
        ? toFiniteNumber(entry.importance, prev?.importance ?? 3)
        : (prev?.importance ?? 3),
      recall_count: entry.recall_count !== undefined
        ? Math.max(0, Math.floor(toFiniteNumber(entry.recall_count, prev?.recall_count ?? 0)))
        : (prev?.recall_count ?? 0),
      flow_state: nextFlowState,
      state_reason: entry.state_reason !== undefined
        ? String(entry.state_reason ?? '')
        : (prev?.state_reason ?? ''),
      state_history: Array.isArray(prev?.state_history)
        ? [...prev.state_history]
        : (Array.isArray(entry.state_history) ? [...entry.state_history] : []),
      updated_at: now,
    };
  }

  /** 在写锁内按最新快照生成变更，整批校验后原子提交。计划函数只做同步计算。 */
  async function writeTributaries(plan, { nowMs = Date.now(), initialize = false } = {}) {
    const filePath = statePath();
    return enqueueWrite(filePath, async () => {
      if (initialize) {
        try {
          await readFile(filePath);
          return { rows: [], alreadyExists: true };
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      const map = await readStateMap(filePath);
      const { entries = [], result } = plan([...map.values()]);
      const rows = entries.map((entry) => {
        const record = buildTributaryRecord(entry, map);
        const parentId = record.follows_event_id;
        if (parentId != null && parentId !== map.get(record.id)?.follows_event_id
            && (typeof parentId !== 'string' || !validRiverFollowUp(map.get(parentId), record, nowMs))) {
          throw new Error('Invalid follows_event_id');
        }
        map.set(record.id, record);
        return record;
      });
      if (rows.length) {
        enforceImmuneLimits(map, getImmuneLimits(), nowMs);
        await writeStateMap(filePath, map);
      }
      return { rows: rows.map((row) => map.get(row.id)), result };
    });
  }

  async function reconcileImmuneCapacity(nowMs = Date.now()) {
    const filePath = statePath();
    return enqueueWrite(filePath, async () => {
      const map = await readStateMap(filePath);
      if (enforceImmuneLimits(map, getImmuneLimits(), nowMs)) await writeStateMap(filePath, map);
    });
  }

  async function upsertTributary(entry = {}) {
    const { rows } = await writeTributaries(() => ({ entries: [entry] }));
    return rows[0];
  }

  /**
   * 2. 标记一次有效唤醒（通过 enqueueWrite 串行化）。
   *    仅当 flow_state === 'active' 时刷新 last_recalled_at 并使 recall_count + 1；
   *    若为 damped 或 merged，则拒绝唤醒并返回拦截原因，不改写计数与唤醒时间。
   */
  async function markEffectiveRecall(id, recalledAt = Date.now()) {
    const key = String(id ?? '').trim();
    if (!key) return { ok: false, blocked: false, reason: '缺少有效的 id', tributary: null };

    const filePath = statePath();
    return enqueueWrite(filePath, async () => {
      const map = await readStateMap(filePath);
      const prev = map.get(key);
      if (!prev) {
        return { ok: false, blocked: false, reason: `未找到支流: ${key}`, tributary: null };
      }

      if (!isActiveTributary(prev, recalledAt)) {
        const reason = prev.flow_state === 'damped'
          ? `支流已截流(damped)，拒绝唤醒${prev.state_reason ? `：${prev.state_reason}` : ''}`
          : `支流状态为 ${prev.flow_state}，拒绝唤醒${prev.state_reason ? `：${prev.state_reason}` : ''}`;
        return {
          ok: false,
          blocked: true,
          flow_state: prev.flow_state,
          reason,
          tributary: prev,
        };
      }

      if (Number.isFinite(toMs(prev.last_recalled_at)) && recalledAt < toMs(prev.last_recalled_at)) {
        return { ok: true, blocked: false, stale: true, tributary: prev };
      }
      const next = {
        ...prev,
        last_recalled_at: recalledAt,
        recall_count: (prev.recall_count ?? 0) + 1,
        updated_at: Math.max(recalledAt, toMs(prev.updated_at) || 0),
      };
      map.set(key, next);
      await writeStateMap(filePath, map);
      return { ok: true, blocked: false, reason: '', tributary: next };
    });
  }

  /**
   * 3. 截流：将支流切换为 'damped'，记录截流原因与 state_history 审计事件。
   */
  async function dampTributary(id, reason = '', updatedAt = Date.now(), meta = {}) {
    const key = String(id ?? '').trim();
    if (!key) throw new Error('dampTributary: 缺少有效的 id');

    const filePath = statePath();
    return enqueueWrite(filePath, async () => {
      const map = await readStateMap(filePath);
      const prev = map.get(key);
      if (!prev) throw new Error(`dampTributary: 未找到支流 ${key}`);
      if (prev.flow_state === 'damped') return prev;
      if (!isActiveTributary(prev, updatedAt)) throw new Error('dampTributary: 仅允许截流有效的 active 支流');

      const cleanReason = String(reason ?? '');
      const next = {
        ...prev,
        flow_state: 'damped',
        state_reason: cleanReason,
        state_history: appendStateHistory(prev.state_history, {
          from: prev.flow_state,
          to: 'damped',
          reason: cleanReason,
          operator: String(meta?.operator ?? 'system'),
          evidence: String(meta?.evidence ?? ''),
          at: updatedAt,
        }),
        updated_at: updatedAt,
      };
      map.set(key, next);
      await writeStateMap(filePath, map);
      return next;
    });
  }

  /**
   * 4. 合流：将支流切换为 'merged'，记录原因与 state_history 审计事件。
   */
  async function markMerged(id, reason = '', updatedAt = Date.now(), meta = {}) {
    const key = String(id ?? '').trim();
    if (!key) throw new Error('markMerged: 缺少有效的 id');

    const filePath = statePath();
    return enqueueWrite(filePath, async () => {
      const map = await readStateMap(filePath);
      const prev = map.get(key);
      if (!prev) throw new Error(`markMerged: 未找到支流 ${key}`);
      const targetId = String(meta.targetId ?? '').trim();
      if (prev.flow_state === 'merged' && prev.merged_into === targetId) return prev;
      if (prev.flow_state !== 'active' && prev.flow_state !== 'damped') {
        throw new Error('markMerged: merged 为终态');
      }
      const target = map.get(targetId);
      if (!target || targetId === key || !isActiveTributary(target, updatedAt) || target.conversation !== prev.conversation) {
        throw new Error('markMerged: 目标必须是本会话另一条有效 active 支流');
      }
      if (!String(reason ?? '').trim()) throw new Error('markMerged: 缺少合流原因');

      const cleanReason = String(reason ?? '');
      const next = {
        ...prev,
        flow_state: 'merged',
        merged_into: targetId,
        state_reason: cleanReason,
        state_history: appendStateHistory(prev.state_history, {
          from: prev.flow_state,
          to: 'merged',
          reason: cleanReason,
          operator: String(meta?.operator ?? 'system'),
          evidence: String(meta?.evidence ?? ''),
          at: updatedAt,
        }),
        updated_at: updatedAt,
      };
      map.set(key, next);
      await writeStateMap(filePath, map);
      return next;
    });
  }

  /**
   * 5. 受控重开：仅允许从 'damped' 恢复为 'active'，强制要求非空 reason，并记录 state_history。
   */
  async function reopenTributary(id, { reason, operator = 'user', evidence = '', updatedAt = Date.now() } = {}) {
    const key = String(id ?? '').trim();
    if (!key) throw new Error('reopenTributary: 缺少有效的 id');
    const cleanReason = String(reason ?? '').trim();
    if (!cleanReason) {
      throw new Error('reopenTributary: 必须提供非空的恢复原因 reason');
    }

    const filePath = statePath();
    return enqueueWrite(filePath, async () => {
      const map = await readStateMap(filePath);
      const prev = map.get(key);
      if (!prev) throw new Error(`reopenTributary: 未找到支流 ${key}`);
      if (prev.flow_state !== 'damped' || prev.superseded_by || isTributaryExpired(prev, updatedAt)) {
        throw new Error(`reopenTributary: 仅允许从 'damped' 状态恢复为 'active'（当前状态: ${prev.flow_state}）`);
      }

      if (!String(evidence ?? '').trim()) throw new Error('reopenTributary: 必须提供恢复依据 evidence');
      const next = {
        ...prev,
        flow_state: 'active',
        state_reason: cleanReason,
        state_history: appendStateHistory(prev.state_history, {
          from: 'damped',
          to: 'active',
          reason: cleanReason,
          operator: String(operator ?? 'user'),
          evidence: String(evidence ?? ''),
          at: updatedAt,
        }),
        updated_at: updatedAt,
      };
      map.set(key, next);
      enforceImmuneLimits(map, getImmuneLimits(), updatedAt);
      await writeStateMap(filePath, map);
      return map.get(key);
    });
  }

  /**
   * 6. 单轮原子批量提交（先截流、再唤醒）：
   *    在单次 enqueueWrite 事务内完成全量内存校验，全部通过后再一次性原子写盘。
   *    支持 turnKey 幂等防重。
   */
  async function applyTurnDecisions({ damped = [], recalled = [], superseded = [], nowMs = Date.now(), turnKey = '', conversation } = {}) {
    const cleanTurnKey = String(turnKey ?? '').trim();
    const inScope = (row) => conversation === undefined || row?.conversation === conversation;
    const filePath = statePath();

    return enqueueWrite(filePath, async () => {
      const map = await readStateMap(filePath);

      // 幂等检查：若 turnKey 非空且账本中任意支流已记录过该 turnKey，直接幂等跳过
      if (cleanTurnKey) {
        for (const item of map.values()) {
          if (
            inScope(item) && (item.last_turn_key === cleanTurnKey ||
            (Array.isArray(item.applied_turn_keys) && item.applied_turn_keys.includes(cleanTurnKey)))
          ) {
            return { ok: true, idempotentSkipped: true, damped: [], recalled: [], superseded: [] };
          }
        }
      }

      const normDamped = [];
      const dampedIdSet = new Set();
      for (const d of Array.isArray(damped) ? damped : []) {
        const id = String(typeof d === 'string' ? d : d?.id ?? '').trim();
        if (!id || dampedIdSet.has(id)) continue;
        if (!map.has(id)) {
          throw new Error(`applyTurnDecisions: 截流目标支流不存在 (${id})，整轮事务已回滚`);
        }
        if (!inScope(map.get(id))) throw new Error('applyTurnDecisions: 截流目标跨会话');
        dampedIdSet.add(id);
        normDamped.push({
          id,
          reason: String((typeof d === 'object' ? d?.reason : '') ?? '对话达成翻篇/截流共识'),
          operator: String((typeof d === 'object' ? d?.operator : '') ?? 'judge'),
          evidence: String((typeof d === 'object' ? d?.evidence || d?.user_quote : '') ?? ''),
        });
      }

      const normSuperseded = [];
      const supersededIdSet = new Set();
      for (const s of Array.isArray(superseded) ? superseded : []) {
        const id = String(typeof s === 'string' ? s : s?.id ?? '').trim();
        if (!id || supersededIdSet.has(id) || dampedIdSet.has(id)) continue;
        if (!map.has(id)) {
          throw new Error(`applyTurnDecisions: 取代目标支流不存在 (${id})，整轮事务已回滚`);
        }
        if (!inScope(map.get(id))) throw new Error('applyTurnDecisions: 取代目标跨会话');
        supersededIdSet.add(id);
        normSuperseded.push({
          id,
          reason: String((typeof s === 'object' ? s?.reason : '') ?? '已被新事实取代'),
          operator: String((typeof s === 'object' ? s?.operator : '') ?? 'judge'),
          evidence: String((typeof s === 'object' ? s?.evidence || s?.user_quote : '') ?? ''),
          replacementId: String((typeof s === 'object' ? s?.replacementId : '') ?? '').trim(),
        });
      }

      const normRecalled = [];
      const recalledIdSet = new Set();
      for (const r of Array.isArray(recalled) ? recalled : []) {
        const id = String(typeof r === 'string' ? r : r?.id ?? '').trim();
        // 严格顺序：同一轮已被截流/取代的支流绝不再唤醒
        if (!id || dampedIdSet.has(id) || supersededIdSet.has(id) || recalledIdSet.has(id)) continue;
        if (!map.has(id)) {
          throw new Error(`applyTurnDecisions: 唤醒目标支流不存在 (${id})，整轮事务已回滚`);
        }
        if (!inScope(map.get(id))) throw new Error('applyTurnDecisions: 唤醒目标跨会话');
        recalledIdSet.add(id);
        normRecalled.push({ id });
      }

      const dampedOut = [];
      const recalledOut = [];
      const supersededOut = [];
      let mutated = false;

      // 阶段 1：内存应用所有截流
      for (const d of normDamped) {
        const prev = map.get(d.id);
        if (!isActiveTributary(prev, nowMs)) continue;
        if (nowMs < (toMs(prev.state_history?.at(-1)?.at) || 0)) continue;
        const next = {
          ...prev,
          flow_state: 'damped',
          state_reason: d.reason,
          state_history: appendStateHistory(prev.state_history, {
            from: prev.flow_state,
            to: 'damped',
            reason: d.reason,
            operator: d.operator,
            evidence: d.evidence,
            at: nowMs,
          }),
          updated_at: nowMs,
        };
        map.set(d.id, next);
        dampedOut.push(next);
        mutated = true;
      }

      // 阶段 1.5：内存应用取代标记（旧版失效，不删除；与 write-sync 同一写法。
      // judge 路径尚无新条目 id 时，superseded_by 记判定来源以便审计。）
      for (const s of normSuperseded) {
        const prev = map.get(s.id);
        if (!isActiveTributary(prev, nowMs)) continue;
        const next = {
          ...prev,
          valid_to: nowMs,
          superseded_by: s.replacementId || (cleanTurnKey ? `judge:${cleanTurnKey}` : 'judge'),
          supersede_reason: s.reason,
          updated_at: nowMs,
        };
        map.set(s.id, next);
        supersededOut.push(next);
        mutated = true;
      }

      // 阶段 2：内存应用所有有效唤醒（仅限 active 状态）
      for (const r of normRecalled) {
        const prev = map.get(r.id);
        if (!isActiveTributary(prev, nowMs)) continue;
        if (nowMs < (toMs(prev.last_recalled_at) || 0) || nowMs < (toMs(prev.state_history?.at(-1)?.at) || 0)) continue;
        const next = {
          ...prev,
          last_recalled_at: nowMs,
          recall_count: (prev.recall_count ?? 0) + 1,
          updated_at: nowMs,
        };
        map.set(r.id, next);
        recalledOut.push(next);
        mutated = true;
      }

      const receiptId = normDamped[0]?.id ?? normSuperseded[0]?.id ?? normRecalled[0]?.id;
      if (cleanTurnKey && receiptId) {
        const row = map.get(receiptId);
        const keys = new Set(Array.isArray(row.applied_turn_keys) ? row.applied_turn_keys : []);
        if (row.last_turn_key) keys.add(row.last_turn_key);
        keys.add(cleanTurnKey);
        row.applied_turn_keys = [...keys];
        row.last_turn_key = cleanTurnKey;
        mutated = true;
      }
      if (mutated) await writeStateMap(filePath, map);

      return {
        ok: true,
        idempotentSkipped: false,
        damped: dampedOut,
        recalled: recalledOut,
        superseded: supersededOut,
      };
    });
  }

  /**
   * 7. 按会话过滤返回所有 flow_state === 'active' 的支流。
   */
  async function listActiveTributaries({ conversation } = {}) {
    const map = await readStateMap(statePath());
    const convFilter = conversation !== undefined && conversation !== null && String(conversation).trim() !== ''
      ? String(conversation).trim()
      : null;

    const out = [];
    for (const item of map.values()) {
      if (item.flow_state !== 'active') continue;
      if (convFilter !== null && item.conversation !== convFilter) continue;
      out.push(item);
    }
    return out;
  }

  return {
    get root() {
      return getRoot();
    },
    statePath,
    getTributary,
    listAllTributaries,
    upsertTributary,
    writeTributaries,
    reconcileImmuneCapacity,
    markEffectiveRecall,
    dampTributary,
    markMerged,
    reopenTributary,
    applyTurnDecisions,
    listActiveTributaries,
  };
}

// 顶层便捷入口：始终动态读取当前 RIVER_ROOT（未设时落到系统临时目录沙盒）
const defaultStore = createRiverStore();
export const upsertTributary = (entry) => defaultStore.upsertTributary(entry);
export const markEffectiveRecall = (id, recalledAt) => defaultStore.markEffectiveRecall(id, recalledAt);
export const dampTributary = (id, reason, updatedAt, meta) => defaultStore.dampTributary(id, reason, updatedAt, meta);
export const markMerged = (id, reason, updatedAt, meta) => defaultStore.markMerged(id, reason, updatedAt, meta);
export const reopenTributary = (id, opts) => defaultStore.reopenTributary(id, opts);
export const applyTurnDecisions = (opts) => defaultStore.applyTurnDecisions(opts);
export const listActiveTributaries = (opts) => defaultStore.listActiveTributaries(opts);
export const getTributary = (id) => defaultStore.getTributary(id);
export const listAllTributaries = () => defaultStore.listAllTributaries();
