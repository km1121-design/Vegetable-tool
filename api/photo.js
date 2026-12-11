/**
 * 注意点の写真を見る。
 *
 *   GET ?id=…  … {mime, data}（data は base64。画面で data URL にして表示する）
 *
 * ログインした人だけ。しかも、どれかの配送先の注意点に付いている写真の ID だけを返す
 * （シート側でも、ドライブの「縁 野菜配送 写真」フォルダの中のファイルしか読まない）。
 */

import { requireUser } from '../src/auth/users.js';
import { runOps, read } from '../src/storage/sheet.js';
import { NOTES, noteFromRow } from '../src/domain/tables.js';

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  // 写真を返す前に必ずシートを読む（そこでコードを確かめる）ので、ここでは聞かない
  const user = await requireUser(request, response, { verify: false });
  if (!user) return;
  if (request.method !== 'GET') return response.status(405).json({ code: 'server', error: 'GET で呼び出してください。' });

  const id = String(request.query?.id ?? '');
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(id)) return response.status(400).json({ code: 'invalid', error: '写真の指定が正しくありません。' });
  try {
    const [notes] = await runOps(user.code, [read(NOTES)]);
    const known = notes.rows.map(noteFromRow).some((n) => n.photos.includes(id));
    if (!known) return response.status(404).json({ code: 'not_found', error: 'その写真は見つかりません。' });
    const [file] = await runOps(user.code, [{ op: 'fileGet', id }]);
    // 写真は変わらないので、その端末には1日覚えさせる（ほかの人の端末や途中の経路には残さない）
    response.setHeader('Cache-Control', 'private, max-age=86400');
    return response.status(200).json({ mime: file.mime, data: file.data });
  } catch (error) {
    console.error('[photo]', error);
    return response.status(error.status ?? 500).json({
      code: error.code ?? 'server',
      error: error.message ?? '写真を読めませんでした。',
      ...(error.detail ? { detail: error.detail } : {}),
    });
  }
}
