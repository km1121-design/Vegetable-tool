/**
 * 利用コードを確かめ、通行証を発行する。コードの一覧はシートの「利用者」タブにある。
 *
 *   POST {code}              … ログイン。通行証を返し、Cookie（HttpOnly）にも置く
 *   POST {action:'resume'}   … ログインを戻す・延ばす（アプリを開くたびに呼ぶ。90 日延びる）
 *   POST {action:'logout'}   … Cookie を消す
 *
 * 端末の保存（localStorage）はブラウザが消すことがある（iPhone はしばらく開かないと消す など）ので、
 * Cookie からも戻せるようにして、端末ごとに何度もログインしなくてよいようにする（SBS配送ツールと同じ作り）。
 */

import { lookupUser, normalizeCode } from '../src/auth/users.js';
import { SESSION_DAYS, issueSession, readBearer, verifySession } from '../src/auth/session.js';
import { appsScriptConfig } from '../src/storage/appsScript.js';

/** 総当たりを遅くするため、失敗時は少し待ってから返す。 */
const FAILURE_DELAY_MS = 800;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') return response.status(405).json({ code: 'server', error: 'POSTで呼び出してください。' });
  if (!appsScriptConfig()) return response.status(501).json({ code: 'not_configured', error: '保存先が設定されていません。' });

  if (request.body?.action === 'resume') return resume(request, response);
  if (request.body?.action === 'logout') {
    response.setHeader('Set-Cookie', sessionCookie(''));
    return response.status(200).json({ ok: true });
  }

  const code = normalizeCode(request.body?.code);
  let user;
  try {
    user = code ? await lookupUser(code) : null;
  } catch (error) {
    console.error('[login]', error);
    return response.status(error?.code === 'not_configured' ? 500 : 502).json({
      code: error?.code === 'not_configured' ? 'not_configured' : 'network',
      error: error?.message ?? 'コードの確認先に接続できませんでした。',
      ...(error?.detail ? { detail: error.detail } : {}),
    });
  }

  if (!user) {
    await wait(Number(process.env.LOGIN_FAILURE_DELAY_MS ?? FAILURE_DELAY_MS));
    return response.status(401).json({ code: 'unauthorized', error: 'コードが違うか、使えなくなっています。' });
  }
  const token = issueSession({ name: user.name, code });
  response.setHeader('Set-Cookie', sessionCookie(token));
  response.status(200).json({ token, user: user.name, admin: user.admin });
}

const COOKIE_NAME = 'enishi_session';

/** 通行証の Cookie。ログインの受け口（/api/login）にだけ送られ、画面の JavaScript からは読めない。 */
export function sessionCookie(token) {
  const age = token ? SESSION_DAYS * 86_400 : 0;
  return `${COOKIE_NAME}=${token}; Max-Age=${age}; Path=/api/login; HttpOnly; Secure; SameSite=Strict`;
}

function readCookie(request) {
  const header = String(request.headers?.cookie ?? '');
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === COOKIE_NAME) return rest.join('=') || null;
  }
  return null;
}

/**
 * ログインを戻す・延ばす。端末の通行証（Bearer）か Cookie の通行証を確かめ、
 * シートでコードがまだ有効なら、期限を新しくした通行証を返す。
 * 戻せないとき（通行証が無い・期限切れ・コードが停止）は 200 で token: null（画面はコードを求める）。
 * シートに届かないときは 502（画面はログインを消さずに、そのまま使い続ける）。
 */
async function resume(request, response) {
  const session = verifySession(readBearer(request)) ?? verifySession(readCookie(request));
  if (!session) return response.status(200).json({ token: null });
  let user;
  try {
    user = await lookupUser(session.code);
  } catch (error) {
    console.error('[resume]', error);
    return response.status(502).json({ code: 'network', error: 'コードの確認先に接続できませんでした。' });
  }
  if (!user) {
    response.setHeader('Set-Cookie', sessionCookie(''));
    return response.status(200).json({ token: null });
  }
  const token = issueSession({ name: user.name, code: normalizeCode(session.code) });
  response.setHeader('Set-Cookie', sessionCookie(token));
  return response.status(200).json({ token, user: user.name, admin: user.admin });
}
