#!/usr/bin/env node
/**
 * 从 KyleBing/english-vocabulary（BSD-3-Clause）导入 CET4 / CET6 词条。
 *
 * 用法：
 *   node scripts/import-vocab.mjs
 *   node scripts/import-vocab.mjs --levels CET4
 *   node scripts/import-vocab.mjs --out data/vocab.json
 *
 * 说明：GitHub Contents API 对 >1 MB 的文件不返回 content，
 * 因此这里先取元数据，再用 Git Blobs API 下载 base64。
 */

import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'KyleBing/english-vocabulary';
const API = `https://api.github.com/repos/${REPO}`;

const FILES = {
  CET4: 'json/3-CET4-顺序.json',
  CET6: 'json/4-CET6-顺序.json',
};

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const outPath = resolve(ROOT, argValue('--out', 'data/vocab.json'));
const requestedLevels = argValue('--levels', 'CET4,CET6')
  .split(',')
  .map((level) => level.trim().toUpperCase())
  .filter((level) => FILES[level]);

if (requestedLevels.length === 0) {
  console.error('没有可导入的级别。可选：CET4, CET6');
  process.exit(1);
}

async function github(path, attempt = 0) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      'User-Agent': 'cet-vocab-review/1.0',
      Accept: 'application/vnd.github+json',
      ...(process.env.GITHUB_TOKEN
        ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
        : {}),
    },
  });
  if (response.status === 403 || response.status === 429) {
    const retryAfter = Number(response.headers.get('retry-after') || 0);
    if (attempt < 3) {
      const wait = Math.max(retryAfter, 2 ** attempt) * 1000;
      console.warn(`GitHub 限流，${wait / 1000}s 后重试…`);
      await new Promise((resolveWait) => setTimeout(resolveWait, wait));
      return github(path, attempt + 1);
    }
  }
  if (!response.ok) {
    throw new Error(`GitHub API ${path} -> ${response.status} ${response.statusText}`);
  }
  return response.json();
}

async function fetchJsonFile(path) {
  const meta = await github(`/contents/${encodeURIComponent(path)}?ref=master`);
  let content;
  if (meta.encoding === 'base64' && meta.content) {
    content = Buffer.from(meta.content, 'base64').toString('utf8');
  } else {
    const blob = await github(`/git/blobs/${meta.sha}`);
    if (blob.encoding !== 'base64' || !blob.content) {
      throw new Error(`无法读取 ${path}`);
    }
    content = Buffer.from(blob.content, 'base64').toString('utf8');
  }
  return JSON.parse(content);
}

function normalizeType(type) {
  if (typeof type !== 'string') return '';
  const raw = type.trim().toLowerCase().replace(/\.$/, '');
  const map = {
    n: 'n.',
    v: 'v.',
    vt: 'vt.',
    vi: 'vi.',
    adj: 'adj.',
    adv: 'adv.',
    prep: 'prep.',
    conj: 'conj.',
    pron: 'pron.',
    num: 'num.',
    art: 'art.',
    int: 'int.',
    interj: 'int.',
    aux: 'aux.',
    abbr: 'abbr.',
    phrase: 'phr.',
    phr: 'phr.',
  };
  return map[raw] || (raw ? `${raw}.` : '');
}

function formatMeaning(entry) {
  const raw = Array.isArray(entry.translations)
    ? entry.translations
    : entry.translation
      ? [{ translation: entry.translation, type: '' }]
      : [];

  const groups = new Map();
  for (const item of raw) {
    if (!item) continue;
    const text =
      typeof item === 'string'
        ? item.trim()
        : String(item.translation || item.definition || item.def || '').trim();
    if (!text) continue;
    const type = normalizeType(item.type);
    const key = type || '·';
    if (!groups.has(key)) groups.set(key, []);
    const list = groups.get(key);
    if (!list.includes(text)) list.push(text);
  }

  const parts = [];
  for (const [type, list] of groups) {
    const label = type === '·' ? '' : `${type} `;
    parts.push(`${label}${list.join('，')}`);
  }
  const meaning = parts
    .join('；')
    .replace(/\s+/g, ' ')
    .replace(/\s*([，；。、：])\s*/g, '$1')
    .trim();
  return meaning.slice(0, 320);
}

function formatExample(entry) {
  const pieces = [];
  if (Array.isArray(entry.sentences) && entry.sentences[0]?.sentence) {
    const sentence = entry.sentences[0];
    const trans = sentence.translation ? ` ${sentence.translation}` : '';
    pieces.push(`${sentence.sentence}${trans}`.trim());
  }
  if (Array.isArray(entry.phrases)) {
    for (const phrase of entry.phrases) {
      if (!phrase?.phrase || !phrase?.translation) continue;
      pieces.push(`${phrase.phrase}：${phrase.translation}`);
      if (pieces.length >= 2) break;
    }
  }
  const example = pieces.join('；').replace(/\s+/g, ' ').trim();
  return example ? example.slice(0, 260) : null;
}

function wordId(word) {
  return String(word || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function mergeLevel(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a === b) return a;
  return 'CET4/CET6';
}

async function main() {
  console.log(`词库来源：https://github.com/${REPO}`);
  console.log(`导入级别：${requestedLevels.join(', ')}`);

  const ref = await github('/git/ref/heads/master');
  const commit = ref.object?.sha || 'master';

  const words = new Map();
  const levelCounts = {};

  for (const level of requestedLevels) {
    const path = FILES[level];
    console.log(`下载 ${level}：${path}`);
    const entries = await fetchJsonFile(path);
    if (!Array.isArray(entries)) throw new Error(`${path} 不是数组`);
    levelCounts[level] = entries.length;

    for (const entry of entries) {
      const word = String(entry.word || '').trim();
      const id = wordId(word);
      if (!id || !/^[a-z][a-z'’ .-]*$/.test(id)) continue;
      const meaning = formatMeaning(entry);
      if (!meaning) continue;
      const example = formatExample(entry);

      const existing = words.get(id);
      if (existing) {
        existing.level = mergeLevel(existing.level, level);
        if (meaning.length > existing.meaning.length) existing.meaning = meaning;
        if (!existing.example && example) existing.example = example;
      } else {
        words.set(id, {
          id,
          word,
          meaning,
          example,
          level,
        });
      }
    }
    console.log(`  ${level} 读取 ${entries.length} 条，累计去重 ${words.size} 条`);
  }

  const list = [...words.values()];
  const byLevel = list.reduce((acc, word) => {
    acc[word.level] = (acc[word.level] || 0) + 1;
    return acc;
  }, {});

  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    source: {
      name: REPO,
      url: `https://github.com/${REPO}`,
      commit,
      license: 'BSD-3-Clause',
      files: requestedLevels.map((level) => FILES[level]),
    },
    count: list.length,
    levels: byLevel,
    words: list,
  };

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(payload), 'utf8');

  // 默认词库同时留一份内置备份，供设置页“恢复内置词库”使用。
  if (resolve(outPath) === resolve(ROOT, 'data/vocab.json')) {
    await copyFile(outPath, resolve(ROOT, 'data/vocab.builtin.json'));
  }

  // 附上许可证，满足 BSD-3-Clause 的再分发要求。
  let licenseText = '';
  try {
    const license = await github('/license');
    licenseText = Buffer.from(license.content || '', 'base64').toString('utf8');
  } catch (error) {
    console.warn(`许可证下载失败：${error.message}`);
    licenseText = 'BSD-3-Clause; see https://github.com/KyleBing/english-vocabulary/blob/master/LICENSE';
  }
  const notice = `# 第三方词库声明

本目录中的 \`vocab.json\` 来源于：

- 项目：${REPO}
- 地址：https://github.com/${REPO}
- 提交：${commit}
- 许可证：BSD-3-Clause
- 原始文件：${requestedLevels.map((level) => FILES[level]).join('、')}

词条释义与词组版权归原项目及原作者所有；本项目仅做本地复习用途的格式转换。

## License

\`\`\`text
${licenseText.trim()}
\`\`\`
`;
  await writeFile(resolve(ROOT, 'data/THIRD_PARTY_NOTICES.md'), notice, 'utf8');

  console.log('');
  console.log(`完成：${list.length} 条 -> ${outPath}`);
  console.log(`级别分布：${JSON.stringify(byLevel)}`);
  console.log(`示例：${JSON.stringify(list.slice(0, 2), null, 2)}`);
}

main().catch((error) => {
  console.error('导入失败：', error);
  process.exit(1);
});
