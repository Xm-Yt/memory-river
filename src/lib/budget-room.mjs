/**
 * 记忆各节能用多少 token —— 一处算清楚（2026-11-06 23:2x）。
 *
 * 病根：`trimToBudget` 原来只认 `INPUT_BUDGET_TOKENS = 14000` 这个「成本上限」，
 * 不知道整条请求里还有两样东西先占地方 —— **工具定义**（`TOOLS`，60+ 个，
 * 约 9972 字 ≈ 7670 token，每轮固定要带）和**输出预算**。于是记忆节挤满 14000 之后，
 * 再叠上工具表就顶到 `PAYLOAD_LIMIT_TOKENS`，发出去前被 `enforcePayload` 拦下，
 * 整轮白发。2026-11-06 23:0x 实测：system 13283 字 + 工具 9972 字 ≈ 20317 token > 20000。
 *
 * 所以额度的口径改成**两个上限取小**：
 *   一、成本上限（`INPUT_BUDGET_TOKENS`）—— 这是钱，不许因为 payload 宽就跟着涨；
 *   二、真实剩余（`PAYLOAD_LIMIT_TOKENS − 工具定义 − 输出预算 − 预留`）—— 这是能不能发出去。
 *
 * 只改「怎么算」，不改任何记忆判据：谁会加载、先丢哪节、按什么截，都还在原处。
 */

function positiveEnvInteger(name, fallback, env = process.env) {
  const raw = env?.[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

export const DEFAULT_PAYLOAD_RESERVE_TOKENS = 8000;
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 16000;
export const PAYLOAD_RESERVE_TOKENS = DEFAULT_PAYLOAD_RESERVE_TOKENS;
export const OUTPUT_RESERVE_TOKENS = DEFAULT_OUTPUT_RESERVE_TOKENS;
export const MIN_SECTION_BUDGET = 3000;       // 再紧也得给记忆留这么多，否则等于失忆

export function resolvePayloadReserveTokens(env = process.env) {
  return positiveEnvInteger('RIVER_PAYLOAD_RESERVE_TOKENS', DEFAULT_PAYLOAD_RESERVE_TOKENS, env);
}

export function resolveOutputReserveTokens(env = process.env) {
  return positiveEnvInteger('RIVER_OUTPUT_RESERVE_TOKENS', DEFAULT_OUTPUT_RESERVE_TOKENS, env);
}

/**
 * @param {object} o
 * @param {number} o.costLimit      成本上限（默认 14000）
 * @param {number} o.payloadLimit   整条请求的硬上限
 * @param {number} o.toolsTokens    工具定义本身占的 token
 * @param {number} o.outputTokens   这一轮留多少给输出
 * @param {number} o.reserve        这一句 + 工具结果的余量
 * @param {Record<string, string | undefined>} o.env
 * @returns {{budget:number, room:number, boundBy:'cost'|'room'|'floor'}}
 */
export function sectionBudget({
  costLimit = 14000,
  payloadLimit = 32000,
  toolsTokens = 0,
  outputTokens,
  reserve,
  env = process.env,
} = {}) {
  const effectiveOutputTokens = outputTokens !== undefined ? outputTokens : resolveOutputReserveTokens(env);
  const effectiveReserve = reserve !== undefined ? reserve : resolvePayloadReserveTokens(env);
  const room = Number(payloadLimit) - Number(toolsTokens) - Number(effectiveOutputTokens) - Number(effectiveReserve);
  const raw = Math.min(Number(costLimit), room);
  if (!Number.isFinite(raw) || raw < MIN_SECTION_BUDGET) {
    return { budget: MIN_SECTION_BUDGET, room: Math.floor(room), boundBy: 'floor' };
  }
  return { budget: Math.floor(raw), room: Math.floor(room), boundBy: raw === Number(costLimit) ? 'cost' : 'room' };
}

/** 一段文本估多少 token —— 与主流程 `CHARS_PER_TOKEN = 1.3` 同一口径。 */
export function roughTokensOf(text, charsPerToken = 1.3) {
  return Math.ceil(String(text ?? '').length / charsPerToken);
}
