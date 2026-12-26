import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const SCAN_DIRS = ['src', 'types', 'tests', 'examples', 'scripts'];
const SCAN_FILES = ['README.md', 'CHANGELOG.md', '.env.example'];
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const SELF_REL_PATH = 'scripts/sanitize-check.mjs';

const FORBIDDEN_PATHS = [
  {
    name: 'private-companion-file',
    regex: /^src\/lib\/(?:voice-lab|study-history-filter|knowledge-card-index)\.mjs$/i,
  },
];

const RULES = [
  {
    name: 'private-drive-path',
    regex: new RegExp('(?:D:' + '[/\\\\]{1,2}' + 'ShiMo|C:' + '[/\\\\]{1,2}' + 'Users' + '[/\\\\]{1,2}' + ')', 'i'),
  },
  {
    name: 'unix-home-path',
    regex: /(?<![A-Za-z0-9_])(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+)\//,
  },
  {
    name: 'shimo-env-or-ident',
    regex: new RegExp('(?:' + 'SHIMO_' + '|' + 'shimo' + '\\.)', 'i'),
  },
  {
    name: 'private-persona-name',
    regex: /\u987e\u8bd7\u9ed8|\u661f\u68a6\u6620\u77b3/,
  },
  {
    name: 'private-legacy-ident',
    regex: /qq-memory|zayuapi/i,
  },
  {
    name: 'private-companion-module',
    regex: /voice-lab|VOICE-LAB|study-history-filter|knowledge-card-index|card-index\.jsonl/i,
  },
  {
    name: 'private-companion-sticker',
    regex: /loadStickerCatalog|readStickerSettings|currentSticker|\[\[图片:|表情包/,
  },
  {
    name: 'private-companion-rvc-song',
    regex: /RIVER_SONG_DIR|vocals\.wav|\[\[唱:|(?<![A-Za-z0-9_])RVC(?![A-Za-z0-9_])/,
  },
  {
    name: 'private-companion-journal-conventions',
    regex: /TOOLS-CONVENTIONS\.md|write_journal|journal-nudge-/i,
  },
  {
    name: 'private-companion-kb-cards',
    regex: /30-卡片|loadKnowledgePointers|search_local_knowledge|我的手艺本|momentsHelper|skillTools|reflectionEngine|paint-result/,
  },
  {
    name: 'private-judge-dialog-leak',
    regex: /约是我定的，破了就是破了|给你放半个小时假|行，我放风去了/,
  },
  {
    name: 'api-key-openai-like',
    regex: /\bsk-[A-Za-z0-9]{20,}\b/,
  },
  {
    name: 'api-key-google',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    name: 'api-key-github',
    regex: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  },
  {
    name: 'api-key-slack',
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
];

function collectFiles() {
  const files = [];

  function walk(dirPath) {
    if (!existsSync(dirPath)) return;
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(REPO_ROOT, full).replace(/\\/g, '/');
        if (rel !== SELF_REL_PATH) {
          files.push({ full, rel });
        }
      }
    }
  }

  for (const dir of SCAN_DIRS) {
    walk(join(REPO_ROOT, dir));
  }

  for (const file of SCAN_FILES) {
    const full = join(REPO_ROOT, file);
    if (existsSync(full) && statSync(full).isFile()) {
      files.push({ full, rel: file.replace(/\\/g, '/') });
    }
  }

  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

function scanFile({ full, rel }) {
  const hits = [];
  for (const rule of FORBIDDEN_PATHS) {
    if (rule.regex.test(rel)) {
      hits.push({
        file: rel,
        line: 1,
        rule: rule.name,
        snippet: `Forbidden private companion file in OSS core: ${rel}`,
      });
    }
  }

  const buf = readFileSync(full);
  if (buf.includes(0)) return hits;

  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    for (const rule of RULES) {
      if (rule.regex.test(lineText)) {
        hits.push({
          file: rel,
          line: i + 1,
          rule: rule.name,
          snippet: lineText.trim().slice(0, 140),
        });
      }
    }
  }

  return hits;
}

function main() {
  const files = collectFiles();
  const allHits = [];
  for (const file of files) {
    allHits.push(...scanFile(file));
  }

  if (allHits.length > 0) {
    for (const hit of allHits) {
      console.error(`${hit.file}:${hit.line} [${hit.rule}] ${hit.snippet}`);
    }
    console.error(`sanitize-check failed: ${allHits.length} issue(s) found across ${files.length} file(s).`);
    process.exit(1);
  }

  console.log(`sanitize-check passed: ${files.length} file(s) scanned, 0 issues.`);
}

main();
