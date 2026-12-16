/**
 * 画面の自動試験用のサーバー。本物の apps-script/endpoint.gs を模擬シートで動かし（Google には接続しない）、
 * dev-server.js で public/ と /api/ を配る。利用コード 1111（山田）・9999（事務＝管理者）でログインできる。
 */

process.env.APPS_SCRIPT_URL = 'https://script.example/exec';
process.env.PORT = process.env.E2E_PORT || '8799';
const harness = await import('../sheet-harness.js');
process.env.APPS_SCRIPT_TOKEN = harness.TOKEN;
process.env.LOGIN_FAILURE_DELAY_MS = '0';
harness.loadAppsScript([['山田', '1111', true, ''], ['事務', '9999', true, '管理者']]);
// 保存先のデータベース（はじめはシート。管理者 9999 が画面から切り替えられる）。シートへは少し遅れて写す
const db = harness.makeStore({ sync: false, schedule: (ms) => setTimeout(() => db.core.flush().catch(() => {}), Math.min(ms, 200)) });
globalThis.__enishiStore = db.store;
await import('../../dev-server.js');
