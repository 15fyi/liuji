/**
 * 词库增强：把 2020–2025 六级真题词频、真题原句、相关词组挂到词条上。
 *
 * 频率数据是离线生成的 data/frequency.json；启动时按需加载。
 * 词组优先级：真题原句片段 > 现有词典词组 > 按词性自动组搭配。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const FREQUENCY_PERIOD = '2020-2025';
export const FREQUENCY_PAPERS = 35;

const EDGE_STOPWORDS = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'his', 'her', 'their',
  'our', 'your', 'its', 'my', 'some', 'any', 'all', 'both', 'each', 'every',
  'and', 'or', 'but', 'so', 'because', 'although', 'while', 'if', 'when',
  'as', 'than', 'then', 'also', 'very', 'more', 'most', 'such', 'only',
  'they', 'them', 'we', 'you', 'he', 'she', 'it', 'us',
  'can', 'could', 'would', 'should', 'will', 'may', 'might', 'must',
  'from', 'about', 'into', 'over', 'under', 'between', 'through',
  'during', 'without', 'within', 'with', 'in', 'on', 'at', 'by', 'for',
  'to', 'of',
]);

function normalizeKey(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function cleanSentence(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function emptyFrequency() {
  return {
    rank: 0,
    total: 0,
    documents: 0,
    months: 0,
    years: 0,
    importance: 0,
    period: FREQUENCY_PERIOD,
    papers: FREQUENCY_PAPERS,
    source: null,
  };
}

export function loadFrequency(dataDir) {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, 'frequency.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object' || !raw.records) return null;
    return raw;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function lookup(frequency, word) {
  if (!frequency?.records) return null;
  const key = normalizeKey(word);
  if (frequency.records[key]) return frequency.records[key];
  const canonical = frequency.aliases?.[key];
  return canonical ? frequency.records[canonical] || null : null;
}

function splitDictionaryPhrases(example) {
  if (!example) return [];
  const out = [];
  for (const raw of String(example).split(/[；;]/)) {
    const part = raw.trim();
    if (!part) continue;
    const [english, ...rest] = part.split(/[:：]/);
    const text = (rest.length ? english : part).trim();
    const gloss = rest.join('：').trim();
    if (rest.length) {
      if (/[A-Za-z]/.test(text)) out.push({ text, gloss: gloss || null, source: '词典' });
      continue;
    }
    // “poor quality：质量差的；品质低劣的” 的第二段是上一条的中文释义，不是新词组。
    if (/[A-Za-z]/.test(text)) {
      out.push({ text, gloss: null, source: '词典' });
    } else if (out.length) {
      const previous = out[out.length - 1];
      previous.gloss = previous.gloss ? `${previous.gloss}；${text}` : text;
    }
  }
  return out;
}

/** 从真题原句中截取包含目标词的 3–4 词片段。 */
export function extractExamPhrase(sentence, word) {
  const text = cleanSentence(sentence);
  const key = normalizeKey(word);
  if (!text || !key) return null;
  const tokens = [...text.matchAll(/[A-Za-z][A-Za-z'’-]*/g)].map((match) => ({
    text: match[0],
    index: match.index,
  }));
  const at = tokens.findIndex((token) => normalizeKey(token.text) === key);
  if (at < 0) return null;

  let start = Math.max(0, at - 1);
  let end = Math.min(tokens.length - 1, at + 2);
  while (start < at && EDGE_STOPWORDS.has(normalizeKey(tokens[start].text))) start += 1;
  while (end > at && EDGE_STOPWORDS.has(normalizeKey(tokens[end].text))) end -= 1;
  // 目标词在句首时，向后多取一个词，避免只剩 “word + 介词”。
  if (start === at && end < at + 3 && end < tokens.length - 1) {
    end = Math.min(tokens.length - 1, at + 3);
    while (end > at && EDGE_STOPWORDS.has(normalizeKey(tokens[end].text))) end -= 1;
  }
  if (start === end) {
    if (at > 0) start = at - 1;
    else if (at < tokens.length - 1) end = at + 1;
  }

  const slice = tokens.slice(start, end + 1);
  const phrase = slice.map((token) => token.text).join(' ');
  if (!phrase || normalizeKey(phrase) === key) return null;
  return { text: phrase, gloss: null, source: '真题' };
}

export function autoPhrases(word, meaning) {
  const text = String(word || '').trim();
  if (!text) return [];
  const pos = String(meaning || '').trim().toLowerCase();
  let patterns;
  if (/^n\./.test(pos)) {
    patterns = [`${text} of ...`, `a ${text}`];
  } else if (/^v\./.test(pos)) {
    patterns = [`${text} sth.`, `${text} to do sth.`];
  } else if (/^adj\./.test(pos)) {
    patterns = [`be ${text}`, `${text} enough`];
  } else if (/^adv\./.test(pos)) {
    patterns = [`${text} enough`];
  } else {
    patterns = [`${text} in context`];
  }
  return patterns.map((pattern) => ({ text: pattern, gloss: null, source: '自组' }));
}

function dedupePhrases(items, word) {
  const out = [];
  const seen = new Set();
  const key = normalizeKey(word);
  for (const item of items) {
    if (!item?.text) continue;
    const text = String(item.text).replace(/\s+/g, ' ').trim();
    const normalized = normalizeKey(text);
    if (!text || normalized === key || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push({
      text,
      gloss: item.gloss || null,
      source: item.source || '词典',
    });
    if (out.length >= 4) break;
  }
  return out;
}

export function enrichVocabulary(vocab, frequency) {
  if (!vocab || !Array.isArray(vocab.words)) return vocab;
  for (const word of vocab.words) {
    const record = lookup(frequency, word.word);
    word.frequency = record
      ? {
          rank: Number(record.rank) || 0,
          total: Number(record.total) || 0,
          documents: Number(record.documents) || 0,
          months: Number(record.months) || 0,
          years: Number(record.years) || 0,
          importance: Number(record.importance) || 0,
          period: FREQUENCY_PERIOD,
          papers: FREQUENCY_PAPERS,
          source: record.sourceFile ? String(record.sourceFile).split(/[\\/]/).pop() : null,
        }
      : emptyFrequency();
    word.examSentence = cleanSentence(record?.examSentence) || null;

    const examPhrase = word.examSentence ? extractExamPhrase(word.examSentence, word.word) : null;
    const dictionary = splitDictionaryPhrases(word.example);
    const combined = [examPhrase, ...dictionary].filter(Boolean);
    word.phrases = dedupePhrases(
      combined.length >= 2 ? combined : [...combined, ...autoPhrases(word.word, word.meaning)],
      word.word,
    );
    if (word.phrases.length === 0) {
      word.phrases = dedupePhrases(autoPhrases(word.word, word.meaning), word.word);
    }
  }
  return vocab;
}
