/**
 * シートの汎用スクリプト（apps-script/endpoint.gs の action 'run'）を呼ぶ小さな部品。
 * ops は1回の呼び出し・1つのロックの中で順に実行され、結果は同じ順で返る。
 */

import { callAppsScript } from './appsScript.js';

export const read = (table, where) => ({ op: 'read', tab: table.tab, ...(where ? { where } : {}) });
export const upsert = (table, rows, extra = {}) => ({ op: 'upsert', tab: table.tab, header: table.header, rows, ...extra });
export const replace = (table, where, rows) => ({ op: 'replace', tab: table.tab, header: table.header, where, rows });

/** ops を実行して、結果の配列を返す。 */
export async function runOps(code, ops) {
  const data = await callAppsScript({ action: 'run', code, ops });
  if (!Array.isArray(data.results) || data.results.length !== ops.length) {
    throw { status: 502, code: 'server', message: 'シートからの応答が正しくありません。', detail: 'results' };
  }
  return data.results;
}
