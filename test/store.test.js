/**
 * 保存先のデータベース（src/storage/storeCore.js・tableStore.js）の試験。
 * 本物の apps-script/endpoint.gs を模擬のシートで動かし、データベースとシートが同じ中身になることを確かめる。
 *（API 全体をデータベースの形で通す試験は `npm run test:db` ＝ test/app.test.js を ENISHI_STORE=db で）
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { TOKEN, loadAppsScript, makeStore, makeSheet, call } from './sheet-harness.js';

process.env.APPS_SCRIPT_URL = 'https://script.example/exec';
process.env.APPS_SCRIPT_TOKEN = TOKEN;
process.env.LOGIN_FAILURE_DELAY_MS = '0';

const { default: login } = await import('../api/login.js');
const { default: day } = await import('../api/day.js');
const { default: nittou } = await import('../api/nittou.js');
const { default: health } = await import('../api/health.js');
const { default: storeApi } = await import('../api/store.js');
const { runOps, read, upsert } = await import('../src/storage/sheet.js');
const { STOPS, PAYS } = await import('../src/domain/tables.js');

const USERS = [['山田', '1111', true, ''], ['事務', '9999', '', '管理者'], ['鈴木', '3333', true, '']];
const ROWS = [
  { run: '1', name: '見本商店', address: '東京都板橋区見本1-1', note: '9時まで' },
  { run: '1', name: '見本食堂', address: '東京都豊島区見本2-2', note: '' },
  { run: '2', name: '見本バル', address: '東京都新宿区見本5-5', note: '14時まで' },
];

const signIn = async (code) => (await call(login, { body: { code } })).data.token;
const openDay = async (token, date) => (await call(day, { method: 'GET', url: `/api/day?date=${date}&course=${encodeURIComponent('新宿コース')}`, token })).data;
const cells = (tab) => (tab ? tab.rows.slice(1).map((r) => r.map((v) => String(v ?? ''))) : []);

/** シートと、そこにつないだデータベース（その場で写すかは sync で選ぶ）。fetch の回数と、止める仕掛けつき。 */
function setup({ sync = true, ...options } = {}) {
  const sheet = loadAppsScript(USERS);
  const db = makeStore({ sync, ...options });
  globalThis.__enishiStore = db.store;
  const real = globalThis.fetch;
  const net = { down: false, calls: 0 };
  globalThis.fetch = async (...args) => {
    net.calls += 1;
    if (net.down) throw new TypeError('fetch failed');
    return real(...args);
  };
  return { ...sheet, ...db, net };
}

test('切り替える前はシートに直接書く。データベースは空のまま', async () => {
  const { tab, core } = setup();
  const token = await signIn('1111');
  const saved = await call(day, { token, body: { action: 'save', date: '2031-03-03', course: '新宿コース', rows: ROWS } });
  assert.equal(saved.status, 200);
  assert.equal(cells(tab('配送')).length, 3);
  assert.equal(core.status().mode, 'sheet');
  assert.equal(core.status().rows['配送'], 0);
  const h = await call(health, { method: 'GET' });
  assert.deepEqual(h.data.store, { mode: 'sheet', waiting: 0, parked: 0 });
});

test('切り替え：管理者だけ。シートの中身を読み込み、その後の書き込みはデータベースに入り、シートにも同じ内容が写る', async () => {
  const { tab, core, net } = setup();
  const token = await signIn('1111');
  const admin = await signIn('9999');
  await call(day, { token, body: { action: 'save', date: '2031-03-03', course: '新宿コース', rows: ROWS } });
  await call(nittou, { token, body: { kind: 'start', date: '2031-03-03', course: '新宿コース' } });
  const before = await openDay(token, '2031-03-03');

  // 管理者でない人は見ることも切り替えることもできない
  assert.equal((await call(storeApi, { method: 'GET', token })).status, 403);
  assert.equal((await call(storeApi, { token, body: { do: 'toDb' } })).status, 403);
  assert.equal(core.mode(), 'sheet');
  assert.equal((await call(storeApi, { token: admin, body: { do: 'なにか' } })).status, 400);

  const switched = await call(storeApi, { token: admin, body: { do: 'toDb' } });
  assert.equal(switched.status, 200);
  assert.equal(switched.data.mode, 'db');
  assert.equal(switched.data.rows['配送'], 3);
  assert.equal(switched.data.rows['日当'], 1);

  // 読み込んだ内容は、シートのときと同じに見える
  const after = await openDay(token, '2031-03-03');
  assert.deepEqual(after.stops, before.stops);

  // 開くだけならシートを呼ばない（コードの確かめは控えを使う）
  const token2 = await signIn('3333');
  await openDay(token2, '2031-03-03');
  net.calls = 0;
  await openDay(token2, '2031-03-03');
  assert.equal(net.calls, 0, '2回目に開くときはシートを呼ばない');

  // 完了 → データベースに入り、シートにも写る
  const id = after.stops[0].id;
  const done = await call(day, { token, body: { action: 'doneMany', date: '2031-03-03', course: '新宿コース', ids: [id], done: true } });
  assert.equal(done.status, 200);
  assert.ok(done.data.stops.find((s) => s.id === id).doneAt);
  const sheetRow = cells(tab('配送')).find((r) => r[0] === id);
  assert.ok(sheetRow.includes('山田'), 'シートにも完了者が写っている');
  assert.equal(core.status().waiting, 0);

  // データベースとシートの中身が同じ
  const viaDb = (await runOps('9999', [read(STOPS)]))[0].rows;
  globalThis.__enishiStore = undefined;
  const viaSheet = (await runOps('9999', [read(STOPS)]))[0].rows;
  assert.deepEqual(viaDb, viaSheet);
});

test('決まりはシートと同じ：利用者タブは読めない。日当は自分の行だけ（管理者は全員分）', async () => {
  const { core } = setup();
  await call(storeApi, { token: await signIn('9999'), body: { do: 'toDb' } });
  assert.equal(core.mode(), 'db');
  await assert.rejects(runOps('9999', [{ op: 'read', tab: '利用者' }]), (e) => e.code === 'forbidden');
  await call(nittou, { token: await signIn('1111'), body: { kind: 'start', date: '2031-03-04', course: '新宿コース' } });
  await call(nittou, { token: await signIn('3333'), body: { kind: 'start', date: '2031-03-04', course: '新宿コース' } });
  assert.deepEqual((await runOps('1111', [read(PAYS)]))[0].rows.map((r) => r['名前']), ['山田']);
  assert.equal((await runOps('9999', [read(PAYS)]))[0].rows.length, 2);
  // ほかの人の名前では書けない（自分の名前に直される）・ほかの人の行は直せない
  const [mine] = (await runOps('1111', [read(PAYS)]))[0].rows;
  await assert.rejects(runOps('3333', [upsert(PAYS, [{ ...mine, '件数': '99' }])]), (e) => e.code === 'forbidden');
  await assert.rejects(runOps('0000', [read(PAYS)]), (e) => e.code === 'unauthorized');
});

test('シートに届かないとき：完了はデータベースに入り、写し待ちに残る。届くようになったら順番どおりに写る', async () => {
  const { tab, core, net, scheduled } = setup({ sync: false });
  const token = await signIn('1111');
  await call(day, { token, body: { action: 'save', date: '2031-03-05', course: '新宿コース', rows: ROWS } });
  const admin = await signIn('9999');
  await call(storeApi, { token: admin, body: { do: 'toDb' } });
  const { stops } = await openDay(token, '2031-03-05');

  net.down = true;
  for (const s of stops.slice(0, 2)) {
    const r = await call(day, { token, body: { action: 'doneMany', date: '2031-03-05', course: '新宿コース', ids: [s.id], done: true } });
    assert.equal(r.status, 200, 'シートが止まっていても完了できる');
  }
  assert.equal((await openDay(token, '2031-03-05')).stops.filter((s) => s.doneAt).length, 2);
  assert.equal(core.status().waiting, 2);
  await core.flush();
  assert.equal(core.status().waiting, 2, '写せなかった分は残る');
  assert.match(core.status().mirrorErr, /\S/);
  assert.ok(scheduled.at(-1) >= 5000, '間を空けて送り直す');
  assert.ok(!cells(tab('配送')).some((r) => r.includes('山田')));
  const h = await call(health, { method: 'GET' });
  assert.equal(h.data.store.waiting, 2);

  // 写し残しがある間は、シートに戻せない・シートから取り込み直せない
  const back = await call(storeApi, { token: admin, body: { do: 'toSheet' } });
  assert.equal(back.status, 502, '管理者の確かめもシートに届かない');
  net.down = false;
  net.calls = 0;
  await core.flush();
  assert.equal(core.status().waiting, 0);
  assert.equal(net.calls, 1, '同じ人の続きは1回にまとめて写す');
  assert.equal(cells(tab('配送')).filter((r) => r.includes('山田')).length, 2);

  // 戻す：写し残しが無ければ戻せて、その後はシートに直接書く
  assert.equal((await call(storeApi, { token: admin, body: { do: 'toSheet' } })).data.mode, 'sheet');
  await call(day, { token, body: { action: 'doneMany', date: '2031-03-05', course: '新宿コース', ids: [stops[2].id], done: true } });
  assert.equal(cells(tab('配送')).filter((r) => r.includes('山田')).length, 3);
});

test('止めた利用コード：数分のうちに使えなくなる。その人の写し残しはよけておき、管理者が写し直せる', async () => {
  let now = 1_000_000;
  const { tab, core, net, jobs } = setup({ sync: false, now: () => now });
  const token = await signIn('1111');
  await call(day, { token, body: { action: 'save', date: '2031-03-06', course: '新宿コース', rows: ROWS } });
  const admin = await signIn('9999');
  await call(storeApi, { token: admin, body: { do: 'toDb' } });
  const { stops } = await openDay(token, '2031-03-06');

  // シートが止まっている間に完了 → そのあとコードを止める
  net.down = true;
  await call(day, { token, body: { action: 'doneMany', date: '2031-03-06', course: '新宿コース', ids: [stops[0].id], done: true } });
  net.down = false;
  tab('利用者').rows.find((r) => r[0] === '山田')[2] = '停止';

  // 控えが新しい間（5分）は通る。古くなると裏で確かめ直し、次からは通らない
  assert.equal((await call(day, { method: 'GET', url: '/api/day?date=2031-03-06', token })).status, 200);
  now += 6 * 60e3;
  assert.equal((await call(day, { method: 'GET', url: '/api/day?date=2031-03-06', token })).status, 200);
  await Promise.all(jobs.splice(0));
  assert.equal((await call(day, { method: 'GET', url: '/api/day?date=2031-03-06', token })).status, 401);

  // 止めたコードの写し残しは、よけておく（後ろの人の分は止めない）
  const token3 = await signIn('3333');
  await call(day, { token: token3, body: { action: 'doneMany', date: '2031-03-06', course: '新宿コース', ids: [stops[1].id], done: true } });
  await core.flush();
  assert.equal(core.status().parked, 1);
  assert.equal(core.status().waiting, 0);
  assert.ok(cells(tab('配送')).some((r) => r.includes('鈴木')));
  assert.ok(!cells(tab('配送')).some((r) => r.includes('山田')));
  assert.equal((await call(storeApi, { token: admin, body: { do: 'toSheet' } })).status, 409, 'よけた分がある間は戻せない');
  assert.equal(core.mode(), 'db');

  // 管理者が写し直す → シートにも入る
  const retried = await call(storeApi, { token: admin, body: { do: 'retry' } });
  assert.equal(retried.data.parked, 0);
  assert.ok(cells(tab('配送')).some((r) => r.includes('山田')));
});

test('シートを手で直したとき：「シートから取り込み直す」でデータベースに入る。コースのタブは自動で読み直す', async () => {
  let now = 1_000_000;
  const { tab, core, jobs, sheets } = setup({ now: () => now });
  sheets.push(makeSheet('コース', [['コース', '曜日'], ['新宿コース', '']]));
  const token = await signIn('1111');
  await call(day, { token, body: { action: 'save', date: '2031-03-07', course: '新宿コース', rows: ROWS } });
  const admin = await signIn('9999');
  await call(storeApi, { token: admin, body: { do: 'toDb' } });
  const { stops } = await openDay(token, '2031-03-07');

  // 配送タブを手で直す → そのままではアプリに出ない → 取り込み直すと出る
  const head = tab('配送').rows[0];
  tab('配送').rows.find((r) => r[0] === stops[0].id)[head.indexOf('備考')] = '手で直した備考';
  assert.notEqual((await openDay(token, '2031-03-07')).stops[0].note, '手で直した備考');
  assert.equal((await call(storeApi, { token: admin, body: { do: 'pull' } })).data.mode, 'db');
  assert.equal((await openDay(token, '2031-03-07')).stops[0].note, '手で直した備考');

  // コースのタブはシートが正：5分たつと裏で読み直す
  const courses = async () => (await openDay(token, '2031-03-07')).courses;
  const first = await courses();
  tab('コース').appendRow(['足したコース', '']);
  assert.deepEqual(await courses(), first);
  now += 6 * 60e3;
  await courses();
  await Promise.all(jobs.splice(0));
  assert.ok((await courses()).includes('足したコース'));
  assert.equal(core.status().waiting, 0, 'コースのタブはシートへ写し返さない');
});

test('切り替えの途中は待ってもらう。途中で止まったら、切り替える前の保存先に戻る', async () => {
  let now = 1_000_000;
  const { core } = setup({ now: () => now });
  const token = await signIn('1111');
  core.setMeta('switchFrom', 'sheet');
  core.setMeta('switchAt', now);
  core.setMeta('mode', 'switching');
  const r = await call(day, { method: 'GET', url: '/api/day?date=2031-03-08', token });
  assert.equal(r.status, 503);
  assert.equal(r.data.code, 'busy');
  now += 3 * 60e3;
  assert.equal((await call(day, { method: 'GET', url: '/api/day?date=2031-03-08', token })).status, 200);
  assert.equal(core.mode(), 'sheet');
});
