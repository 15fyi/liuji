/**
 * 本地 JSON 持久化。
 *
 * - data/vocab.json    词库（导入后可替换）
 * - data/progress.json 学习进度、配置、进行中的会话
 *
 * 写入采用“临时文件 + rename”，并在覆盖前保留一份 .bak。
 */

import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { enrichVocabulary } from './enrich.mjs';
import {
  emptyProgress,
  normalizeProgress,
  normalizeVocabulary,
} from './progress.mjs';
import { DEFAULT_CONFIG, STATE_VERSION } from './scheduler.mjs';

export { emptyProgress } from './progress.mjs';

async function readJson(file) {
  const text = await readFile(file, 'utf8');
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}

async function writeJsonAtomic(file, value, { backup = false } = {}) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  if (backup) {
    try {
      await copyFile(file, `${file}.bak`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  try {
    await rename(tmp, file);
  } catch (error) {
    // Windows 上极少数情况下 rename 覆盖会失败，退化为复制。
    if (error.code === 'EPERM' || error.code === 'EEXIST') {
      await copyFile(tmp, file);
      const { unlink } = await import('node:fs/promises');
      await unlink(tmp).catch(() => {});
    } else {
      throw error;
    }
  }
}

export class Store {
  constructor({ dataDir, frequency = null }) {
    this.dataDir = dataDir;
    this.vocabPath = join(dataDir, 'vocab.json');
    this.progressPath = join(dataDir, 'progress.json');
    this.frequency = frequency;
    this.vocab = null;
    this.progress = null;
    this._chain = Promise.resolve();
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true });
    this.vocab = enrichVocabulary(normalizeVocabulary(await readJson(this.vocabPath)), this.frequency);
    try {
      const raw = await readJson(this.progressPath);
      const legacy = (Number(raw?.version) || 1) < STATE_VERSION;
      this.progress = normalizeProgress(raw);
      if (legacy) await this.saveProgress({ backup: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.progress = emptyProgress();
      await this.saveProgress({ backup: false });
    }
    return this;
  }

  async saveProgress({ backup = true } = {}) {
    this.progress.updatedAt = new Date().toISOString();
    await writeJsonAtomic(this.progressPath, this.progress, { backup });
  }

  async saveVocab(vocab) {
    this.vocab = enrichVocabulary(normalizeVocabulary(vocab), this.frequency);
    await writeJsonAtomic(this.vocabPath, this.vocab, { backup: true });
    return this.vocab;
  }

  /** 串行化所有写操作，避免快速点击造成并发覆盖。 */
  mutate(fn) {
    const run = this._chain.then(async () => {
      const result = await fn(this.progress, this.vocab);
      await this.saveProgress();
      return result;
    });
    this._chain = run.catch(() => {});
    return run;
  }

  async resetProgress({ keepConfig = true } = {}) {
    return this.mutate((progress) => {
      const config = keepConfig ? progress.config : DEFAULT_CONFIG;
      const fresh = emptyProgress(config);
      fresh.createdAt = progress.createdAt;
      Object.assign(progress, fresh);
      return progress;
    });
  }

  async replaceProgress(raw) {
    return this.mutate((progress) => {
      Object.assign(progress, normalizeProgress(raw));
      return progress;
    });
  }
}
