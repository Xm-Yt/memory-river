import { randomUUID } from 'node:crypto';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const fs = { mkdir, rename, unlink, writeFile };
const retryCodes = new Set(['EPERM', 'EACCES', 'EBUSY']);
const maxAttempts = 30;

/** Replace a text file without truncating its previous version on failure. */
export async function writeAtomicText(file, text, { fileOps = fs, wait = delay, createParent = true } = {}) {
  if (createParent) await fileOps.mkdir(dirname(file), { recursive: true });
  const temp = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  let cleanTemp = true;
  try {
    try {
      await fileOps.writeFile(temp, text, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') cleanTemp = false;
      throw error;
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        await fileOps.rename(temp, file);
        cleanTemp = false;
        return;
      } catch (error) {
        if (attempt >= maxAttempts || !retryCodes.has(error.code)) throw error;
        await wait(Math.min(500, 10 * attempt));
      }
    }
  } finally {
    if (cleanTemp) await fileOps.unlink(temp).catch(() => {});
  }
}
