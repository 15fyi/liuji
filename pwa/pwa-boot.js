/* PWA 启动入口：先初始化 IndexedDB 本地 API，再加载与电脑版相同的 app.js。 */

import { createPwaApi } from './pwa-api.js';
import { createIdbStore } from './pwa-store.js';

async function start() {
  const builtinUrl = new URL('./data/vocab.builtin.json', import.meta.url).href;
  const store = createIdbStore({ builtinUrl });
  const loaded = await store.load();
  const pwa = createPwaApi({
    store,
    vocab: loaded.vocab,
    progress: loaded.progress,
  });
  window.__CET_PWA__ = true;
  window.__CET_PWA_API__ = (path, options) => pwa.api(path, options);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((error) => {
      console.warn('Service Worker 注册失败（仍可在线使用）：', error);
    });
  }

  await import('./app.js');
}

start().catch((error) => {
  console.error(error);
  const view = document.querySelector('#view');
  if (view) {
    view.innerHTML = `
      <section class="empty">
        <div class="eyebrow">离线准备失败</div>
        <h1>本地数据还没准备好。</h1>
        <p>请确认浏览器允许本站使用存储，然后刷新页面重试。</p>
        <p class="muted">${String(error?.message || error)}</p>
      </section>`;
  }
});
