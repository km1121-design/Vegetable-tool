/**
 * Cloudflare Workers の入口（静的ファイル＋API）。
 *
 * Cloudflare の「Workers」として作ったプロジェクトは `npx wrangler deploy` で出る。
 * 画面（public/）は Workers の静的アセットとして配り、/api/<名前> だけをここで受けて、
 * Pages 用の入口（functions/api/[[route]].js）にそのまま渡す。処理を二重に持たないため。
 */

import { onRequest } from './functions/api/[[route]].js';
import { StoreCore } from './src/storage/storeCore.js';

const reply = (data) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });

/**
 * 保存先のデータベース（Durable Object。中は SQLite）。1つだけ作り（名前 'main'）、全部の読み書きがここを通る。
 * 中身の決まりは src/storage/storeCore.js。ここは Cloudflare の道具（SQL・まとまり・目覚まし）をつなぐだけ。
 */
export class Store {
  constructor(ctx, env) {
    this.ctx = ctx;
    for (const [key, value] of Object.entries(env ?? {})) {
      if (typeof value === 'string') process.env[key] = value;
    }
    const storage = ctx.storage;
    this.core = new StoreCore({
      sql: (query, ...params) => storage.sql.exec(query, ...params).toArray(),
      tx: (fn) => storage.transactionSync(fn),
      // ms ミリ秒後に alarm() を呼んでもらう（もっと早い予定があれば、そのまま）
      schedule: (ms) => ctx.waitUntil((async () => {
        const at = Date.now() + ms;
        const set = await storage.getAlarm();
        if (set == null || set > at) await storage.setAlarm(at);
      })().catch((error) => console.error('[store] alarm', error))),
      background: (promise) => ctx.waitUntil(promise),
    });
  }

  async fetch(request) {
    try {
      return reply(await this.core.handle(await request.json()));
    } catch (error) {
      if (error instanceof Error) {
        console.error('[store]', error);
        return reply({ error: { status: 500, code: 'server', message: '保存に失敗しました。', detail: String(error.message).slice(0, 200) } });
      }
      return reply({ error });
    }
  }

  /** シートへ写す（書き込みのたび・失敗したら間を空けて）。 */
  async alarm() {
    await this.core.flush();
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/([^/]+)\/?$/);
    // 保存先のデータベースを、処理本体（src/storage/sheet.js）から呼べるようにする
    // つなぎ口（stub）は呼ぶたびに作る。前は最初に作った1つを使い回していて、同時に来た別の人の
    // リクエストがそれを使うと Cloudflare に断られた（Cannot perform I/O on behalf of a different request）
    if (env?.STORE) {
      globalThis.__enishiStore = async (body) => {
        const stub = env.STORE.get(env.STORE.idFromName('main'));
        return (await stub.fetch('https://store/', { method: 'POST', body: JSON.stringify(body) })).json();
      };
    }
    if (match) return onRequest({ request, env, params: { route: [match[1]] }, waitUntil: ctx?.waitUntil?.bind(ctx) });
    if (url.pathname.startsWith('/api/')) {
      return new Response(JSON.stringify({ code: 'not_found', error: '見つかりません。' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
    return env.ASSETS.fetch(request);
  },
};
