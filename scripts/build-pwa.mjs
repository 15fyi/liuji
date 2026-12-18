#!/usr/bin/env node
/**
 * 生成可放到 GitHub Pages 的纯静态 PWA：dist/
 * - 所有资源使用相对路径，站点可部署在仓库子路径下
 * - 预缓存全部资源（含 6662 词词库），首次打开后离线可用
 * - 不复制电脑版 data/progress.json；手机端首次启动为全新进度
 */

import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PUBLIC = join(ROOT, 'public');
const PWA = join(ROOT, 'pwa');
const DIST = join(ROOT, 'dist');

async function listFiles(dir, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full, base)));
    else files.push(relative(base, full).split(sep).join('/'));
  }
  return files.sort();
}

async function copyText(from, to, transform = (text) => text) {
  const text = await readFile(from, 'utf8');
  await mkdir(dirname(to), { recursive: true });
  await writeFile(to, transform(text), 'utf8');
}

async function main() {
  await rm(DIST, { recursive: true, force: true });
  await mkdir(DIST, { recursive: true });

  // 电脑版与 PWA 共用的界面与样式。
  await copyText(join(PUBLIC, 'index.html'), join(DIST, 'index.html'), (html) =>
    html
      .replace('<link rel="icon" href="/favicon.svg" type="image/svg+xml" />', [
        '<link rel="icon" href="./favicon.svg" type="image/svg+xml" />',
        '<link rel="manifest" href="./manifest.webmanifest" />',
        '<link rel="apple-touch-icon" href="./icons/apple-touch-icon.png" />',
        '<meta name="mobile-web-app-capable" content="yes" />',
        '<meta name="apple-mobile-web-app-capable" content="yes" />',
        '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />',
      ].join('\n    '))
      .replace('href="/styles.css"', 'href="./styles.css"')
      .replace('src="/app.js"', 'src="./pwa-boot.js"')
      .replace('本地运行 · 数据只保存在这台电脑', '本地离线 · 数据只保存在这台设备'),
  );
  await cp(join(PUBLIC, 'app.js'), join(DIST, 'app.js'));
  await cp(join(PUBLIC, 'styles.css'), join(DIST, 'styles.css'));
  await cp(join(PUBLIC, 'favicon.svg'), join(DIST, 'favicon.svg'));

  // 浏览器模块：把测试用的 ../lib/ 路径改写为构建后的 ./lib/。
  for (const name of ['pwa-api.js', 'pwa-store.js', 'pwa-boot.js']) {
    await copyText(join(PWA, name), join(DIST, name), (text) =>
      text.replaceAll("'../lib/", "'./lib/"),
    );
  }
  for (const name of ['scheduler.mjs', 'importer.mjs', 'progress.mjs']) {
    await copyText(join(ROOT, 'lib', name), join(DIST, 'lib', name));
  }

  await cp(join(PWA, 'manifest.webmanifest'), join(DIST, 'manifest.webmanifest'));
  await cp(join(PWA, 'icons'), join(DIST, 'icons'), { recursive: true });
  await cp(join(ROOT, 'data', 'vocab.builtin.json'), join(DIST, 'data', 'vocab.builtin.json'));
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const source = name === 'THIRD_PARTY_NOTICES.md' ? join(ROOT, 'data', name) : join(ROOT, name);
    await cp(source, join(DIST, name));
  }

  const files = (await listFiles(DIST)).filter((name) => name !== 'sw.js');
  const precache = ['./', ...files.map((name) => `./${name}`)];
  const hash = createHash('sha256');
  for (const name of files) {
    hash.update(name);
    hash.update(await readFile(join(DIST, name)));
  }
  const version = hash.digest('hex').slice(0, 12);
  const template = await readFile(join(PWA, 'sw.template.js'), 'utf8');
  const sw = template
    .replace('__CACHE_NAME__', `cet-vocab-pwa-${version}`)
    .replace('__PRECACHE__', JSON.stringify(precache, null, 2));
  await writeFile(join(DIST, 'sw.js'), sw, 'utf8');

  const vocab = JSON.parse(await readFile(join(DIST, 'data', 'vocab.builtin.json'), 'utf8'));
  console.log(`PWA 构建完成：${DIST}`);
  console.log(`  词库 ${vocab.count} 条，预缓存 ${precache.length} 项，缓存版本 cet-vocab-pwa-${version}`);
  console.log('  可把 dist/ 目录内容部署到 GitHub Pages（建议走 Actions 构建）。');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
