/**
 * 表の読み書きの入口。ops は1回の呼び出しの中で順に実行され、結果は同じ順で返る。
 *
 * 保存先は2つ：
 *   - シート（apps-script/endpoint.gs の action 'run'）。これまでどおり
 *   - データベース（Cloudflare の Durable Object。src/storage/storeCore.js）。管理者が切り替えたときだけ。
 *     表の op はデータベースで実行し、シートへは裏で写す。写真（file〜）はこれまでどおりシート側のドライブへ
 */

import { callAppsScript } from './appsScript.js';

export const read = (table, where) => ({ op: 'read', tab: table.tab, ...(where ? { where } : {}) });
export const upsert = (table, rows, extra = {}) => ({ op: 'upsert', tab: table.tab, header: table.header, rows, ...extra });
export const replace = (table, where, rows) => ({ op: 'replace', tab: table.tab, header: table.header, where, rows });

/**
 * データベースを呼ぶ。データベースが無い環境（手元・試験の一部）では null。
 * globalThis.__enishiStore は入口（functions/api/[[route]].js）が入れる：(body) => 結果。
 */
export async function storeCall(body) {
  const store = globalThis.__enishiStore;
  if (typeof store !== 'function') return null;
  const data = await store(body);
  if (data?.error) throw data.error;
  return data;
}

const isFile = (op) => /^file/.test(String(op?.op ?? ''));

/** ops を実行して、結果の配列を返す。 */
export async function runOps(code, ops) {
  const tableOps = ops.filter((op) => !isFile(op));
  const viaDb = await storeCall({ action: 'run', code, ops: tableOps });
  if (viaDb?.mode === 'db') {
    const fileOps = ops.filter(isFile);
    const files = fileOps.length ? (await callAppsScript({ action: 'run', code, ops: fileOps })).results : [];
    if (viaDb.results.length !== tableOps.length || files.length !== fileOps.length) {
      throw { status: 502, code: 'server', message: '保存先からの応答が正しくありません。', detail: 'results' };
    }
    let t = 0;
    let f = 0;
    return ops.map((op) => (isFile(op) ? files[f++] : viaDb.results[t++]));
  }
  const data = await callAppsScript({ action: 'run', code, ops });
  if (!Array.isArray(data.results) || data.results.length !== ops.length) {
    throw { status: 502, code: 'server', message: 'シートからの応答が正しくありません。', detail: 'results' };
  }
  return data.results;
}
