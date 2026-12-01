import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const fileFor = data => join(data, 'memoryd', 'system-events.jsonl');
export async function readSystemEvents(data, { now = Date.now(), maxAgeMs = 24 * 3600000 } = {}) {
  let text;
  try { text = await readFile(fileFor(data), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return text.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
    .filter(event => Number.isFinite(event.at) && event.at <= now && event.at >= now - maxAgeMs);
}
export async function appendSystemEvent(data, event) {
  if (!event?.id || !event?.type) throw new Error('system event needs id and type');
  const existing = await readSystemEvents(data, { maxAgeMs: Number.MAX_SAFE_INTEGER });
  if (existing.some(item => item.id === event.id)) return { ok: true, duplicate: true };
  await mkdir(join(data, 'memoryd'), { recursive: true });
  await appendFile(fileFor(data), JSON.stringify({ ...event, at: Date.now(), source: 'system' }) + '\n', 'utf8');
  return { ok: true, duplicate: false };
}
