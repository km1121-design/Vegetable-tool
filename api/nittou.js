/**
 * 日当（誰が・いつ・どのコース・件数・出発と終了の時刻）。1便・2便は分けず、1日1行。
 *
 *   GET  ?month=YYYY-MM          … 自分の分。管理者は &all=1 で全員分
 *   POST {kind:'start'|'end'|'cancelEnd', date, course}
 *        出発・終了を押す。時刻はサーバーの日本時間。件数はシートの配送タブから数える
 *
 * 権限はシート側でも確かめる（ほかの人の日当は管理者しか読めない）。
 */

import { requireUser } from '../src/auth/users.js';
import { runOps, read, upsert } from '../src/storage/sheet.js';
import { STOPS, PAYS, COURSE_TAB, stopFromRow, payFromRow } from '../src/domain/tables.js';
import { courseBook, isDate, jstNow } from '../src/domain/route.js';

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  // 全員分（管理者）を見るときだけ、ここでシートに管理者かを聞く。ほかはシートの読み書きでコードを確かめる
  const user = await requireUser(request, response, { verify: request.method === 'GET' && request.query?.all === '1' });
  if (!user) return;

  try {
    if (request.method === 'GET') {
      const all = request.query?.all === '1';
      if (all && !user.admin) return response.status(403).json({ code: 'forbidden', error: '管理者だけが使えます。' });
      const month = request.query?.month ?? jstNow().date.slice(0, 7);
      if (month && !/^\d{4}-\d{2}$/.test(month)) return response.status(400).json({ code: 'invalid', error: '月は YYYY-MM で指定してください。' });
      // シート側も、管理者でなければ自分の行しか返さない（「名前」の列があるタブの約束）
      const [list] = await runOps(user.code, [read(PAYS)]);
      const pays = list.rows.map(payFromRow)
        .filter((p) => (all || p.name === user.name) && (!month || p.date.slice(0, 7) === month))
        .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
      return response.status(200).json({ month, pays, days: pays.length, done: pays.reduce((sum, p) => sum + (Number(p.done) || 0), 0) });
    }
    if (request.method === 'POST') {
      const kind = request.body?.kind;
      if (!['start', 'end', 'cancelEnd'].includes(kind)) return response.status(400).json({ code: 'invalid', error: '操作の指定が正しくありません。' });
      const date = request.body?.date;
      if (!isDate(date)) return response.status(400).json({ code: 'invalid', error: '日付が正しくありません。' });
      const id = `${date}|${user.name}`;
      const [stopsRes, payRes, courseRes] = await runOps(user.code, [read(STOPS, { 日付: date }), read(PAYS, { 日当ID: id }), read(COURSE_TAB)]);
      const book = courseBook(courseRes.rows);
      const want = request.body?.course;
      const course = book.has(want) || stopsRes.rows.some((r) => r['コース'] === want) ? want : book.forDate(date);
      // 同じ日に別のコースが走ることがあるので、件数はそのコースの分だけ数える
      const stops = stopsRes.rows.map(stopFromRow).filter((s) => (s.course || book.forDate(date)) === course);
      const old = payRes.rows[0];
      if (!old && kind !== 'start') return response.status(409).json({ code: 'no_start', error: '先に「出発」を押してください。' });
      // 件数はその日の配送タブから数える（自分が完了にした数）
      const now = jstNow();
      const row = {
        日当ID: id,
        日付: date,
        名前: user.name,
        コース: course,
        予定件数: String(stops.length),
        完了件数: String(stops.filter((s) => s.doneAt && s.doneBy === user.name).length),
        更新日時: `${now.date} ${now.time}`,
        // 出発は最初に押した時刻を残す（2便の出発で上書きしない。日当は1日1行）
        ...(kind === 'start' && !old?.['出発'] ? { 出発: now.time } : {}),
        ...(kind === 'end' ? { 終了: now.time } : {}),
        ...(kind === 'cancelEnd' ? { 終了: '' } : {}),
      };
      await runOps(user.code, [upsert(PAYS, [row])]);
      return response.status(200).json({ pay: payFromRow({ ...(old ?? {}), ...row }) });
    }
    return response.status(405).json({ code: 'server', error: 'GET か POST で呼び出してください。' });
  } catch (error) {
    console.error('[nittou]', error);
    return response.status(error.status ?? 500).json({
      code: error.code ?? 'server',
      error: error.message ?? '処理に失敗しました。',
      ...(error.detail ? { detail: error.detail } : {}),
    });
  }
}
