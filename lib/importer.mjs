/**
 * 词库导入：支持 JSON、CSV、TXT（制表符/多空格分隔）。
 * 兼容本项目、KyleBing/english-vocabulary、qwerty-learner 的常见字段。
 */

const MAX_WORDS = 20000;

function cleanText(value, maxLength) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function typeLabel(type) {
  if (!type) return '';
  const raw = String(type).trim().toLowerCase().replace(/\.$/, '');
  const map = {
    n: 'n.', v: 'v.', vt: 'vt.', vi: 'vi.', adj: 'adj.', adv: 'adv.',
    prep: 'prep.', conj: 'conj.', pron: 'pron.', num: 'num.', art: 'art.',
    int: 'int.', interj: 'int.', aux: 'aux.', abbr: 'abbr.', phrase: 'phr.',
  };
  return map[raw] || (raw ? `${raw}.` : '');
}

function translationText(value) {
  if (!value) return '';
  if (typeof value === 'string') return cleanText(value, 500);
  if (Array.isArray(value)) {
    const typed = new Map();
    const plain = [];
    for (const item of value) {
      if (item && typeof item === 'object') {
        const label = typeLabel(item.type);
        const text = cleanText(
          item.translation || item.definition || item.def || item.zh || item.meaning,
          500,
        );
        if (!text) continue;
        if (label) {
          if (!typed.has(label)) typed.set(label, []);
          const list = typed.get(label);
          if (!list.includes(text)) list.push(text);
        } else {
          plain.push(text);
        }
      } else {
        const text = translationText(item);
        if (text) plain.push(text);
      }
    }
    const parts = [...typed.entries()].map(([label, list]) => `${label} ${list.join('，')}`);
    if (plain.length) parts.push([...new Set(plain)].join('；'));
    return parts.join('；');
  }
  if (typeof value === 'object') {
    const label = typeLabel(value.type);
    const text = cleanText(
      value.translation || value.definition || value.def || value.zh || value.meaning,
      500,
    );
    return text ? `${label ? `${label} ` : ''}${text}` : '';
  }
  return '';
}

function exampleText(entry) {
  const direct = entry.example || entry.sentence || entry.phrase || entry.usage;
  if (direct && typeof direct === 'string') return cleanText(direct, 300);

  if (Array.isArray(entry.sentences) && entry.sentences.length) {
    const first = entry.sentences[0];
    if (typeof first === 'string') return cleanText(first, 300);
    if (first?.sentence) {
      return cleanText(`${first.sentence}${first.translation ? ` ${first.translation}` : ''}`, 300);
    }
  }
  if (Array.isArray(entry.examples) && entry.examples.length) {
    return cleanText(translationText(entry.examples[0]) || entry.examples[0], 300);
  }
  if (Array.isArray(entry.phrases) && entry.phrases.length) {
    const parts = [];
    for (const phrase of entry.phrases.slice(0, 2)) {
      if (!phrase) continue;
      if (typeof phrase === 'string') parts.push(phrase);
      else if (phrase.phrase && phrase.translation) parts.push(`${phrase.phrase}：${phrase.translation}`);
    }
    if (parts.length) return cleanText(parts.join('；'), 300);
  }
  return '';
}

export function sanitizeWord(word) {
  const value = cleanText(word, 80);
  if (!value) return '';
  if (/[\u4e00-\u9fff]/.test(value)) return '';
  if (!/^[A-Za-z][A-Za-z'’.\- ]*$/.test(value)) return '';
  return value;
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const word = sanitizeWord(entry.word || entry.name || entry.term || entry.en);
  if (!word) return null;

  let meaning =
    translationText(entry.meaning) ||
    translationText(entry.translations) ||
    translationText(entry.trans) ||
    translationText(entry.definition) ||
    translationText(entry.zh) ||
    translationText(entry.chinese) ||
    translationText(entry.translation);
  meaning = cleanText(meaning, 500);
  if (!meaning) return null;

  return {
    id: word.toLowerCase().replace(/\s+/g, ' '),
    word,
    meaning,
    example: exampleText(entry) || null,
    level: cleanText(entry.level || entry.tag || 'CUSTOM', 24) || 'CUSTOM',
  };
}

function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

function parseJson(text) {
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.words)
      ? parsed.words
      : Array.isArray(parsed.data)
        ? parsed.data
        : null;
  if (!list) throw new Error('JSON 需要是数组，或包含 words / data 数组');
  return list.map(normalizeEntry).filter(Boolean);
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length === 0) return [];
  const first = parseCsvLine(lines[0]).map((cell) => cell.toLowerCase());
  const hasHeader = first.some((cell) => ['word', 'name', 'term', '单词'].includes(cell));
  const indexOf = (...names) => first.findIndex((cell) => names.includes(cell));
  const wordIndex = hasHeader ? indexOf('word', 'name', 'term', '单词') : 0;
  const meaningIndex = hasHeader
    ? indexOf('meaning', 'translation', 'trans', 'definition', '释义', '中文')
    : 1;
  const exampleIndex = hasHeader
    ? indexOf('example', 'sentence', 'phrase', '例句')
    : 2;

  const entries = [];
  for (const line of lines.slice(hasHeader ? 1 : 0)) {
    const cells = parseCsvLine(line);
    entries.push({
      word: cells[wordIndex],
      meaning: cells[meaningIndex],
      example: exampleIndex >= 0 ? cells[exampleIndex] : undefined,
    });
  }
  return entries.map(normalizeEntry).filter(Boolean);
}

function parseTxt(text) {
  const entries = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    let word = '';
    let meaning = '';
    if (line.includes('\t')) {
      const index = line.indexOf('\t');
      word = line.slice(0, index);
      meaning = line.slice(index + 1);
    } else {
      const multiSpace = line.match(/^(\S+(?:\s+\S+)?)\s{2,}(.+)$/);
      if (multiSpace) {
        word = multiSpace[1];
        meaning = multiSpace[2];
      } else {
        const single = line.match(/^([A-Za-z][A-Za-z'’.\-]*)\s+(.+)$/);
        if (single) {
          word = single[1];
          meaning = single[2];
        } else if (line.includes(',')) {
          const index = line.indexOf(',');
          word = line.slice(0, index);
          meaning = line.slice(index + 1);
        }
      }
    }
    if (!word || !meaning) continue;
    entries.push({ word, meaning, level: 'CUSTOM' });
  }
  return entries.map(normalizeEntry).filter(Boolean);
}

export function parseImport(text, filename = '') {
  const content = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!content) throw new Error('导入内容为空');

  const lower = filename.toLowerCase();
  const looksJson = content.startsWith('[') || content.startsWith('{');
  let entries;
  let format;

  if (looksJson || lower.endsWith('.json')) {
    entries = parseJson(content);
    format = 'json';
  } else if (lower.endsWith('.csv')) {
    entries = parseCsv(content);
    format = 'csv';
  } else {
    // 没有扩展名时，按内容猜：有逗号表头优先 CSV，否则 TXT。
    const firstLine = content.split(/\r?\n/)[0] || '';
    if (/word\s*,\s*(meaning|translation)/i.test(firstLine)) {
      entries = parseCsv(content);
      format = 'csv';
    } else {
      entries = parseTxt(content);
      format = 'txt';
    }
  }

  const seen = new Set();
  const unique = [];
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    unique.push(entry);
    if (unique.length >= MAX_WORDS) break;
  }
  if (unique.length === 0) throw new Error('没有解析到有效词条，请检查格式');
  return { entries: unique, format, count: unique.length };
}

export function mergeVocabulary(existing, incoming, mode = 'merge') {
  const map = new Map();
  if (mode !== 'replace') {
    for (const word of existing.words) map.set(word.id, { ...word });
  }

  let added = 0;
  let updated = 0;
  for (const item of incoming) {
    const current = map.get(item.id);
    if (!current) {
      map.set(item.id, { ...item });
      added += 1;
      continue;
    }
    let changed = false;
    if (item.meaning.length > current.meaning.length) {
      current.meaning = item.meaning;
      changed = true;
    }
    if (!current.example && item.example) {
      current.example = item.example;
      changed = true;
    }
    if (item.level && item.level !== 'CUSTOM') {
      const parts = [...new Set([...current.level.split('/'), ...item.level.split('/')])]
        .filter((part) => part && part !== 'CUSTOM');
      const nextLevel = parts.join('/');
      if (nextLevel && nextLevel !== current.level) {
        current.level = nextLevel;
        changed = true;
      }
    }
    if (changed) updated += 1;
  }

  const words = [...map.values()];
  const levels = words.reduce((acc, word) => {
    acc[word.level] = (acc[word.level] || 0) + 1;
    return acc;
  }, {});

  return {
    vocabulary: {
      version: 1,
      generatedAt: new Date().toISOString(),
      source:
        mode === 'replace'
          ? { name: 'custom-import', license: 'user-provided' }
          : existing.source,
      count: words.length,
      levels,
      words,
    },
    added,
    updated,
    total: words.length,
  };
}
