/**
 * 保存先（シート／データベース）の様子を見る・切り替える。管理者だけ。
 *
 *   GET                … いまの保存先、シートへ写すのを待っている件数、タブごとの行数
 *   POST {do:'toDb'}    … シートの内容を読み込んで、データベースを正にする（シートへは裏で写す）
 *   POST {do:'toSheet'} … 写し残しが無いことを確かめて、シートに直接書く形へ戻す
 *   POST {do:'pull'}    … シートを手で直したあと、シートの内容でデータベースを入れ替える
 *   POST {do:'retry'}   … 写せずによけてあった記録を、管理者のコードで写し直す
 *
 * 管理者かどうかは画面に頼らず、ここ（シートに聞く）とデータベースの中の両方で確かめる。
 */

import { requireUser } from '../src/auth/users.js';
import { storeCall } from '../src/storage/sheet.js';

const ACTIONS = ['toDb', 'toSheet', 'pull', 'retry'];

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  const user = await requireUser(request, response);
  if (!user) return;
  if (!user.admin) return response.status(403).json({ code: 'forbidden', error: '管理者だけが使えます。' });
  try {
    const what = request.method === 'POST' ? request.body?.do : 'status';
    if (request.method !== 'GET' && request.method !== 'POST') return response.status(405).json({ code: 'invalid', error: 'この操作はできません。' });
    if (what !== 'status' && !ACTIONS.includes(what)) return response.status(400).json({ code: 'invalid', error: '操作の指定が正しくありません。' });
    const status = await storeCall({ action: 'admin', code: user.code, do: what });
    if (!status) return response.status(200).json({ available: false, mode: 'sheet' });
    return response.status(200).json({ available: true, ...status });
  } catch (error) {
    console.error('[store]', error);
    return response.status(error.status ?? 500).json({
      code: error.code ?? 'server',
      error: error.message ?? '処理に失敗しました。',
      ...(error.detail ? { detail: error.detail } : {}),
    });
  }
}
