#!/usr/bin/env node
/**
 * 生成 data/frequency.json：
 * - 来源：wangjiuyi543-ui/cet6-vocabulary 的 2020–2025 年 35 套六级真题词频 CSV
 * - 词频用于新词加权随机；真题原句用于卡片背面的“真题语境”
 *
 * 运行：node scripts/build-frequency.mjs
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, 'data', 'frequency.json');
const API = 'https://api.github.com/repos/wangjiuyi543-ui/cet6-vocabulary/git/blobs/e6c336c990d8e0e2cc0487684f88979b61f415fa';
const SOURCE = 'https://github.com/wangjiuyi543-ui/cet6-vocabulary';
const PERIOD = '2020-2025';
const PAPERS = 35;

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function normalizeKey(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function num(value) {
  const n = Number(String(value ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
}

function aliasesOf(row) {
  const aliases = [];
  for (const field of ['word', 'lemma', 'raw_forms']) {
    const raw = String(row[field] || '');
    for (const part of raw.split(/[,;/|]/)) {
      const key = normalizeKey(part);
      if (key) aliases.push(key);
    }
  }
  return [...new Set(aliases)];
}

async function main() {
  const response = await fetch(API, {
    headers: { 'User-Agent': 'cet-vocab/3', Accept: 'application/vnd.github+json' },
  });
  if (!response.ok) throw new Error(`GitHub API ${response.status}`);
  const blob = await response.json();
  const csv = Buffer.from(blob.content, 'base64').toString('utf8').replace(/^\uFEFF/, '');
  const rows = parseCsv(csv);
  const header = rows.shift().map((name) => name.trim());
  const records = {};
  const aliases = {};
  let withSentence = 0;

  for (const cells of rows) {
    if (cells.length < 5) continue;
    const row = {};
    header.forEach((name, index) => {
      row[name] = cells[index] ?? '';
    });
    const word = String(row.word || '').trim();
    const key = normalizeKey(word);
    if (!key) continue;
    const total = num(row.total_frequency);
    const sentence = String(row.example_sentence_from_exam || '').trim();
    if (sentence) withSentence += 1;
    records[key] = {
      word,
      rank: num(row.rank),
      total,
      documents: num(row.document_count),
      months: num(row.exam_month_count),
      years: num(row.year_count),
      importance: num(row.importance_score),
      level: String(row.part_of_speech || '').trim(),
      examSentence: sentence || null,
      sourceFile: String(row.source_file || '').trim() || null,
    };
    for (const alias of aliasesOf(row)) {
      if (alias !== key && !aliases[alias] && !records[alias]) aliases[alias] = key;
    }
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    source: SOURCE,
    license: '未声明（仅本地个人学习使用）',
    period: PERIOD,
    papers: PAPERS,
    count: Object.keys(records).length,
    withSentence,
    aliases,
    records,
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, `${JSON.stringify(payload)}\n`, 'utf8');

  const top = Object.values(records)
    .sort((a, b) => b.total - a.total)
    .slice(0, 5)
    .map((item) => `${item.word}:${item.total}`);
  console.log(`wrote ${OUT}`);
  console.log(`records=${payload.count} aliases=${Object.keys(aliases).length} sentences=${withSentence}`);
  console.log(`top=${top.join(', ')}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
