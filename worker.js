/**
 * Cloudflare Workers の入口（静的ファイル＋API）。
 *
 * Cloudflare の「Workers」として作ったプロジェクトは `npx wrangler deploy` で出る。
 * 画面（public/）は Workers の静的アセットとして配り、/api/<名前> だけをここで受けて、
 * Pages 用の入口（functions/api/[[route]].js）にそのまま渡す。処理を二重に持たないため。
 */

import { onRequest } from './functions/api/[[route]].js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/([^/]+)\/?$/);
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
