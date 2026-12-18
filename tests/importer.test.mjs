import test from 'node:test';
import assert from 'node:assert/strict';

import { mergeVocabulary, parseImport } from '../lib/importer.mjs';

test('解析本项目 JSON 格式', () => {
  const parsed = parseImport(
    JSON.stringify([
      { word: 'alpha', meaning: '第一个', example: 'alpha test' },
      { word: 'alpha', meaning: '重复词' },
    ]),
    'words.json',
  );
  assert.equal(parsed.format, 'json');
  assert.equal(parsed.count, 1);
  assert.equal(parsed.entries[0].meaning, '第一个');
});

test('解析 qwerty-learner 的 name/trans 字段', () => {
  const parsed = parseImport(
    JSON.stringify([{ name: 'bravo', trans: ['第二个', '喝彩'] }]),
    'qwerty.json',
  );
  assert.equal(parsed.count, 1);
  assert.equal(parsed.entries[0].word, 'bravo');
  assert.equal(parsed.entries[0].meaning, '第二个；喝彩');
});

test('解析 KyleBing 的 translations 字段', () => {
  const parsed = parseImport(
    JSON.stringify([
      {
        word: 'charlie',
        translations: [
          { translation: '查理', type: 'n' },
          { translation: '通信代码', type: 'n' },
        ],
      },
    ]),
    'kyle.json',
  );
  assert.equal(parsed.entries[0].meaning, 'n. 查理，通信代码');
});

test('解析 CSV 表头、引号与逗号', () => {
  const parsed = parseImport(
    'word,meaning,example\ndelta,"第四个, 三角洲","delta wing"\n',
    'words.csv',
  );
  assert.equal(parsed.format, 'csv');
  assert.equal(parsed.entries[0].word, 'delta');
  assert.equal(parsed.entries[0].meaning, '第四个, 三角洲');
  assert.equal(parsed.entries[0].example, 'delta wing');
});

test('解析 TXT 的 Tab 分隔和多空格分隔', () => {
  const tabbed = parseImport('echo\tn. 回声；v. 回响\n', 'a.txt');
  assert.equal(tabbed.entries[0].word, 'echo');
  assert.equal(tabbed.entries[0].meaning, 'n. 回声；v. 回响');

  const spaced = parseImport('foxtrot    n. 狐步舞\n', 'b.txt');
  assert.equal(spaced.entries[0].word, 'foxtrot');
  assert.equal(spaced.entries[0].meaning, 'n. 狐步舞');
});

test('合并保留旧词、替换清空旧词', () => {
  const existing = {
    version: 1,
    source: { name: 'builtin' },
    words: [
      { id: 'alpha', word: 'alpha', meaning: '第一个', level: 'CET4', example: null },
    ],
  };
  const incoming = [
    { id: 'alpha', word: 'alpha', meaning: '第一个，开端', level: 'CUSTOM', example: 'alpha' },
    { id: 'bravo', word: 'bravo', meaning: '第二个', level: 'CUSTOM', example: null },
  ];
  const merged = mergeVocabulary(existing, incoming, 'merge');
  assert.equal(merged.total, 2);
  assert.equal(merged.added, 1);
  assert.equal(merged.updated, 1);
  assert.equal(merged.vocabulary.words[0].meaning, '第一个，开端');

  const replaced = mergeVocabulary(existing, incoming, 'replace');
  assert.equal(replaced.total, 2);
  assert.equal(replaced.vocabulary.source.name, 'custom-import');
});

test('拒绝空内容与无有效词条', () => {
  assert.throws(() => parseImport('', 'x.txt'), /为空/);
  assert.throws(() => parseImport('12345', 'x.txt'), /没有解析到/);
});
