/**
 * 画面の自動試験用のサーバー。本物の apps-script/endpoint.gs を模擬シートで動かし（Google には接続しない）、
 * dev-server.js で public/ と /api/ を配る。利用コード 1111（山田）でログインできる。
 */

process.env.APPS_SCRIPT_URL = 'https://script.example/exec';
process.env.PORT = process.env.E2E_PORT || '8799';
const harness = await import('../sheet-harness.js');
process.env.APPS_SCRIPT_TOKEN = harness.TOKEN;
process.env.LOGIN_FAILURE_DELAY_MS = '0';
harness.loadAppsScript([['山田', '1111', true, '']]);
await import('../../dev-server.js');
