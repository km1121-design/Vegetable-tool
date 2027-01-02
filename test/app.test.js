/**
 * ログイン → 配送リストの読み込み → 完了 → 追加 → 日当 の通し試験と、決まった計算の試験。
 * 本物の apps-script/endpoint.gs を模擬シートで動かす（Google には接続しない）。
 * 配送先の名前・住所・番号はすべて作りもの（本物のリストはキーボックスの番号を含むので入れない）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TOKEN, DB_MODE, loadAppsScript, call } from './sheet-harness.js';

// シートの呼び出しの回数・スクリプトの版は、シートに直接書く形だけの話（データベースが正のときは裏で写す）
const sheetOnly = { skip: DB_MODE };

process.env.APPS_SCRIPT_URL = 'https://script.example/exec';
process.env.APPS_SCRIPT_TOKEN = TOKEN;
process.env.LOGIN_FAILURE_DELAY_MS = '0';

const { default: login } = await import('../api/login.js');
const { default: day } = await import('../api/day.js');
const { default: nittou } = await import('../api/nittou.js');
const { default: health } = await import('../api/health.js');
const { default: photo } = await import('../api/photo.js');
const { default: ocr } = await import('../api/ocr.js');
const { default: eta } = await import('../api/eta.js');
const etaDomain = await import('../src/domain/eta.js');
const route = await import('../src/domain/route.js');
const dayDomain = await import('../src/domain/day.js');
const { issueSession, verifySession } = await import('../src/auth/session.js');
const { SCRIPT_VERSION } = await import('../src/scriptVersion.js');

const USERS = [['山田', '1111', true, ''], ['佐藤', '2222', '停止', ''], ['事務', '9999', '', '管理者'], ['鈴木', '3333', true, '']];

async function signIn(code) {
  const { status, data } = await call(login, { body: { code } });
  assert.equal(status, 200);
  return data.token;
}

/* ---------- 見本の PDF（pdf.js が返す形の文字）を作る ---------- */

// 列の位置は本物の配送リストに近づけてある（会社名 ≒ 180、住所 ≒ 300、備考 ≒ 470）
const H = { name: 179, addr: 299, note: 467 };
const item = (x, y, s, w = s.length * 4.5) => ({ p: 1, x, y, w, s });
const cell = (center, y, s) => item(center - (s.length * 4.5) / 2, y, s);

/** rows: [{name, addr, note, check, y}] / sections: [{y, text}] */
function makeList({ rows, sections = [], withCheckHeader = false, stray = [] }) {
  const items = [
    ...(withCheckHeader ? [item(68, 62, '✔'), item(94, 62, '出発時間')] : []),
    cell(H.name + 9, 62, '会社名'), cell(H.addr + 5, 62, '住所'), cell(H.note + 5, 62, '備考'),
    ...sections.map((s) => item(274, s.y, s.text)),
    ...stray,
  ];
  for (const r of rows) {
    if (r.check) items.push(item(68, r.y, '✔'), item(74, r.y + 1, '️', 0));
    if (r.name) items.push(cell(H.name + 9, r.y, r.name));
    if (r.addr) items.push(cell(H.addr + 5, r.addrY ?? r.y, r.addr));
    for (const [i, line] of (r.note ?? []).entries()) items.push(cell(H.note + 5, (r.noteY ?? r.y) + i * 5, line));
  }
  return items;
}

/** A（コース表）の形：1便・2便、✔ が一部だけ、2行にまたがる備考、2件で1つの住所欄。 */
const LIST_A = makeList({
  withCheckHeader: true,
  sections: [{ y: 73, text: '1便→4時着車、積み込み後に出発' }, { y: 120, text: '2便→1便終了後に戻り次第出発' }],
  rows: [
    { y: 85, check: true, name: '見本商店 一号店', addr: '東京都板橋区見本町１丁目１−１', note: ['9時まで キーボックス 0000'] },
    { y: 96, check: true, name: '見本食堂', addr: '東京都豊島区見本２丁目２−２', note: ['8時まで', '裏口から入る'], noteY: 94 },
    { y: 108, check: false, name: '見本カフェ', addr: '東京都北区見本３丁目３−３' },
    { y: 132, check: true, name: '見本ビル 1F', addr: '東京都新宿区見本4-4-4', addrY: 137, note: ['扉前に置き配可'], noteY: 137 },
    { y: 143, check: true, name: '見本ビル 2F' },
    { y: 154, check: false, name: '見本バル', addr: '東京都新宿区見本５丁目５−５', note: ['14時まで'] },
  ],
});

/** B・C の形：✔ なし。左端に見出しの無い「1」の列がある。 */
const LIST_B = makeList({
  stray: [item(87, 83, '1'), item(87, 96, '1')],
  rows: [
    { y: 83, name: '見本パン', addr: '〒173-0000 東京都板橋区見本６−６', note: ['鍵あり'] },
    { y: 90, name: '見本園 保育園', addr: '〒173-0000 東京都板橋区見本７−７', addrY: 93 },
    { y: 96, name: '見本園 レストラン' },
    { y: 102, name: '見本バーガー', addr: '〒171-0000 東京都豊島区見本８−８ B1F', note: ['ソファーの上に置き配'] },
  ],
});

/* ---------- 決まった計算 ---------- */

test('曜日でコースが決まる（水曜・日曜は専用、ほかはコース表）', () => {
  assert.equal(route.courseForDate('2026-11-23'), 'コース表'); // 月
  assert.equal(route.courseForDate('2026-11-25'), '水曜コース');
  assert.equal(route.courseForDate('2026-11-28'), 'コース表'); // 土
  assert.equal(route.courseForDate('2026-11-29'), '日曜コース');
  assert.equal(route.jstNow(Date.UTC(2026, 10, 22, 20, 5)).date, '2026-11-23');
  assert.equal(route.jstNow(Date.UTC(2026, 10, 22, 20, 5)).time, '05:05');
});

test('A の形：便・✔・複数行の備考・2件で1つの住所欄を読み取る', () => {
  const { stops, checked, error } = route.parseListItems(LIST_A);
  assert.equal(error, undefined);
  assert.deepEqual(stops.map((s) => s.name), ['見本商店 一号店', '見本食堂', '見本カフェ', '見本ビル 1F', '見本ビル 2F', '見本バル']);
  assert.deepEqual(stops.map((s) => s.run), ['1便', '1便', '1便', '2便', '2便', '2便']);
  assert.equal(checked, 4);
  assert.equal(stops[1].note, '8時まで\n裏口から入る');
  assert.equal(stops[0].note, '9時まで キーボックス 0000');
  // 結合された住所欄は2件とも同じ住所・備考
  assert.equal(stops[3].address, '東京都新宿区見本4-4-4');
  assert.equal(stops[4].address, '東京都新宿区見本4-4-4');
  assert.equal(stops[4].note, '扉前に置き配可');
  assert.equal(stops[5].address, '東京都新宿区見本５丁目５−５');

  const picked = route.pickStops(stops);
  assert.deepEqual(picked.map((s) => s.name), ['見本商店 一号店', '見本食堂', '見本ビル 1F', '見本ビル 2F']);
  assert.deepEqual(picked.map((s) => s.order), [1, 2, 3, 4]);
});

test('B・C の形：✔ が無ければ全部。見出しの無い列の「1」は無視する', () => {
  const { stops, checked } = route.parseListItems(LIST_B);
  assert.equal(checked, 0);
  assert.deepEqual(stops.map((s) => s.name), ['見本パン', '見本園 保育園', '見本園 レストラン', '見本バーガー']);
  assert.equal(stops[1].address, '〒173-0000 東京都板橋区見本７−７');
  assert.equal(stops[2].address, '〒173-0000 東京都板橋区見本７−７');
  assert.equal(route.pickStops(stops).length, 4);
});

test('離れた文字のかけらの間には空白を入れ、くっついたかけらはつなぐ', () => {
  const items = [cell(188, 62, '会社名'), cell(304, 62, '住所'), cell(472, 62, '備考'),
    item(173, 80, 'z', 2), item(175.2, 80, 'tt', 3), item(178.2, 80, 'o', 2), item(181.6, 80, 'mo', 6), item(187.6, 80, 'rning', 8),
    item(260, 80, '東京都千代田区見本', 40)];
  assert.equal(route.parseListItems(items).stops[0].name, 'ztto morning');
});

test('見出しの無い PDF は分かる言葉で断る', () => {
  // 見出しの文字が1字ずつに分かれていても落ちない
  const split = [item(80, 62, '会'), item(84.5, 62, '社'), item(89, 62, '名'), item(300, 62, '住'), item(304.5, 62, '所'), item(180, 80, '見本')];
  assert.match(route.parseListItems(split).error, /見出し/);
  assert.match(route.parseListItems([item(10, 10, 'こんにちは')]).error, /見出し/);
  assert.match(route.parseListItems([]).error, /見出し/);
});

test('道案内のリンク（〒を外す・出発地点から10件ずつ・今いる場所から）', () => {
  const one = route.directionsLink('〒160-0000 東京都新宿区見本1-1');
  assert.ok(one.startsWith('https://www.google.com/maps/dir/?api=1&destination='));
  assert.equal(new URL(one).searchParams.get('destination'), '東京都新宿区見本1-1');
  assert.equal(new URL(one).searchParams.get('origin'), null);

  const addresses = Array.from({ length: 23 }, (u, i) => `東京都見本${i + 1}`);
  const links = route.routeLinks(addresses);
  assert.deepEqual(links.map((l) => [l.from, l.to]), [[1, 10], [11, 20], [21, 23]]);
  const first = new URL(links[0].url).searchParams;
  assert.equal(first.get('origin'), '東京都板橋区高島平７丁目３５−３ メゾン新高島平');
  assert.equal(first.get('destination'), '東京都見本10');
  assert.equal(first.get('waypoints').split('|').length, 9);
  assert.equal(new URL(links[1].url).searchParams.get('origin'), '東京都見本10');
  assert.equal(new URL(route.routeLinks(addresses, { from: '' })[0].url).searchParams.get('origin'), null);
});

test('配送先のキーは空白・全角・大文字小文字のゆれをそろえる', () => {
  assert.equal(route.placeKey('麺処かいしん 六本木店'), route.placeKey('麺処かいしん六本木店'));
  assert.equal(route.placeKey('ＥＢＩＺＯ'), route.placeKey('EBIZO'));
  assert.equal(route.placeKey('ztto morning'), route.placeKey('Ztto Morning'));
  assert.notEqual(route.placeKey('バビロン 1F'), route.placeKey('バビロン 2F'));
});

test('急な追加の入力を整える', () => {
  assert.ok(route.cleanStop({ name: '', address: 'x' }).error);
  assert.ok(route.cleanStop({ name: 'x', address: ' ' }).error);
  assert.deepEqual(route.cleanStop({ name: ' 見本 ', address: '東京都 見本', note: 'a\r\n\n b ' }).stop, { name: '見本', address: '東京都 見本', note: 'a\nb', run: '' });
});

/* ---------- 通し試験 ---------- */

test('有効なコードだけがログインでき、全角や空白は吸収する', async () => {
  loadAppsScript(USERS);
  const ok = await call(login, { body: { code: '１１ １１' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user, '山田');
  assert.equal(ok.data.admin, false);
  assert.equal((await call(login, { body: { code: '2222' } })).status, 401, '停止中');
  assert.equal((await call(login, { body: { code: '0000' } })).status, 401, '存在しない');
  assert.equal((await call(login, { body: { code: '9999' } })).data.admin, true);
});

test('PDF を読み込んで保存 → 完了 → 追加 → 読み込み直しても完了と追加は残る', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const date = '2026-11-24';

  const preview = await call(day, { token: yamada, body: { action: 'preview', items: LIST_A } });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.total, 6);
  assert.equal(preview.data.checked, 4);
  assert.equal(preview.data.stops.length, 4);
  assert.equal(tab('配送'), null, 'preview では保存しない');

  const saved = await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.course, 'コース表');
  assert.deepEqual(saved.data.stops.map((s) => s.no), [1, 2, 3, 4]);
  assert.equal(saved.data.routes.length, 1);
  assert.ok(saved.data.stops[0].mapUrl.includes('destination='));
  assert.equal(saved.data.departureName, 'メゾン新高島平');
  assert.ok(saved.data.homeUrl.includes(encodeURIComponent('東京都板橋区高島平７丁目３５−３')), '戻りの道案内は出発地点あて');
  assert.ok(!saved.data.homeUrl.includes('origin='), '戻りは今いる場所から');

  // 2件目を完了に
  const second = saved.data.stops[1];
  const done = await call(day, { token: yamada, body: { action: 'done', date, id: second.id } });
  assert.match(done.data.stops[1].doneAt, /^\d{2}:\d{2}$/);
  assert.equal(done.data.stops[1].doneBy, '山田');
  assert.equal(done.data.restRoutes.length, 1, '途中からは残りの道案内も出る');

  // 1件目の次に急な追加。同じ ID で2回送っても1件
  const add = { action: 'add', date, after: 1, stop: { id: 'add00001', name: '見本 追加店', address: '東京都新宿区見本9-9', note: '急ぎ' } };
  await call(day, { token: yamada, body: add });
  const added = await call(day, { token: yamada, body: add });
  assert.deepEqual(added.data.stops.map((s) => s.name), ['見本商店 一号店', '見本 追加店', '見本食堂', '見本ビル 1F', '見本ビル 2F']);
  assert.equal(added.data.stops[1].added, true);

  // ほかの日は混ざらない
  await call(day, { token: yamada, body: { action: 'save', date: '2026-11-25', items: LIST_B } });
  const wed = await call(day, { token: yamada, method: 'GET', url: '/api/day?date=2026-11-25' });
  assert.equal(wed.data.course, '水曜コース');
  assert.equal(wed.data.stops.length, 4);

  // 同じ日を読み込み直す：完了は残り、追加は足した位置（2番目）に残る
  const again = await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  assert.deepEqual(again.data.stops.map((s) => s.name), ['見本商店 一号店', '見本 追加店', '見本食堂', '見本ビル 1F', '見本ビル 2F']);
  assert.equal(again.data.stops[1].run, '1便', '入れた位置の便になる');
  assert.ok(again.data.stops[2].doneAt);
  const got = await call(day, { token: yamada, method: 'GET', url: `/api/day?date=${date}` });
  assert.equal(got.data.stops.length, 5);
  assert.equal(tab('配送').rows.length, 1 + 5 + 4, '行が余分に増えない');

  // 完了を戻す
  const undo = await call(day, { token: yamada, body: { action: 'done', date, id: again.data.stops[2].id, done: false } });
  assert.equal(undo.data.stops[2].doneAt, '');
});

test('配送タブの行数が足りなくなっても、行を足して書き込める', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  await call(day, { token: yamada, body: { action: 'save', date: '2026-11-24', items: LIST_A } });
  tab('配送').setMaxRows(3);
  const res = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-25', items: LIST_B } });
  assert.equal(res.status, 200);
  assert.ok(tab('配送').getMaxRows() >= 9);
  assert.equal((await call(day, { token: yamada, method: 'GET', url: '/api/day?date=2026-11-24' })).data.stops.length, 4);
});

test('注意点：書いた注意点は次の日の同じ配送先にも出る（空白や全角のゆれは同じ扱い）', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const suzuki = await signIn('3333');
  await call(day, { token: yamada, body: { action: 'save', date: '2026-11-24', items: LIST_A } });

  const saved = await call(day, { token: yamada, body: { action: 'note', date: '2026-11-24', name: '見本商店 一号店', text: ' 裏口のインターホンを押す \r\n月曜は定休 ' } });
  assert.equal(saved.status, 200);
  const first = saved.data.stops.find((s) => s.name === '見本商店 一号店');
  assert.equal(first.caution, '裏口のインターホンを押す\n月曜は定休');
  assert.equal(first.cautionBy, '山田');
  assert.match(first.cautionAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(saved.data.stops.find((s) => s.name === '見本食堂').caution, '');

  // 別の日・別の人・名前の空白と全角がゆれた配送先にも出る
  const other = makeList({ rows: [{ y: 83, name: '見本商店一号店', addr: '東京都板橋区見本町1-1-1' }] });
  const next = await call(day, { token: suzuki, body: { action: 'save', date: '2026-11-26', items: other } });
  assert.equal(next.data.stops[0].caution, '裏口のインターホンを押す\n月曜は定休');

  // 急な追加の配送先にも出る
  const added = await call(day, { token: suzuki, body: { action: 'add', date: '2026-11-26', stop: { id: 'add00002', name: '見本商店　一号店', address: '東京都見本' } } });
  assert.equal(added.data.stops[1].caution, '裏口のインターホンを押す\n月曜は定休');

  // 直すと上書き（行は増えない）。空にすると消える
  await call(day, { token: suzuki, body: { action: 'note', date: '2026-11-26', name: '見本商店一号店', text: '鍵は左のポスト' } });
  assert.equal(tab('注意点').rows.filter((r) => r[1].replace(/\s/g, '') === '見本商店一号店').length, 1);
  const fixed = await call(day, { token: yamada, method: 'GET', url: '/api/day?date=2026-11-24' });
  assert.equal(fixed.data.stops[0].caution, '鍵は左のポスト');
  assert.equal(fixed.data.stops[0].cautionBy, '鈴木');
  const cleared = await call(day, { token: yamada, body: { action: 'note', date: '2026-11-24', name: '見本商店 一号店', text: '  ' } });
  assert.equal(cleared.data.stops[0].caution, '');

  assert.equal((await call(day, { token: yamada, body: { action: 'note', date: '2026-11-24', name: '', text: 'x' } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'note', date: '2026-11-24', name: 'x', text: 'あ'.repeat(501) } })).status, 400);
  assert.equal((await call(day, { body: { action: 'note', date: '2026-11-24', name: 'x', text: 'y' } })).status, 401);
});

const JPEG = `data:image/jpeg;base64,${Buffer.from('fake-jpeg-bytes').toString('base64')}`;

test('写真：注意点に足すとドライブのフォルダに入り、次の日も同じ配送先に出て、消せる', async () => {
  const { drive, tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const suzuki = await signIn('3333');
  await call(day, { token: yamada, body: { action: 'save', date: '2026-11-24', items: LIST_A } });

  const added = await call(day, { token: yamada, body: { action: 'photoAdd', date: '2026-11-24', name: '見本商店 一号店', image: JPEG } });
  assert.equal(added.status, 200);
  const first = added.data.stops[0];
  assert.equal(first.photos.length, 1);
  assert.equal(first.caution, '', '文が無くても写真だけで出る');
  const file = drive.files.get(first.photos[0]);
  assert.equal(file.parent.name, '縁 野菜配送 写真');
  assert.equal(file.blob.mime, 'image/jpeg');
  assert.deepEqual(tab('注意点').rows[0], ['配送先キー', '会社名', '注意点', '更新者', '更新日時', '写真', '鍵', '位置', '標準の備考']);

  // 見る（ログインした人なら誰でも）
  const seen = await call(photo, { token: suzuki, method: 'GET', url: `/api/photo?id=${first.photos[0]}` });
  assert.equal(seen.status, 200);
  assert.equal(seen.data.mime, 'image/jpeg');
  assert.equal(Buffer.from(seen.data.data, 'base64').toString(), 'fake-jpeg-bytes');
  assert.equal((await call(photo, { method: 'GET', url: `/api/photo?id=${first.photos[0]}` })).status, 401);

  // 文を書いても写真は残る。次の日・表記ゆれの配送先にも出る
  await call(day, { token: yamada, body: { action: 'note', date: '2026-11-24', name: '見本商店 一号店', text: '裏口' } });
  const other = makeList({ rows: [{ y: 83, name: '見本商店一号店', addr: '東京都見本' }] });
  const next = await call(day, { token: suzuki, body: { action: 'save', date: '2026-11-26', items: other } });
  assert.deepEqual(next.data.stops[0].photos, first.photos);
  assert.equal(next.data.stops[0].caution, '裏口');

  // 5枚まで（画面にも枚数を返す）
  assert.equal(next.data.maxPhotos, 5);
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await call(day, { token: yamada, body: { action: 'photoAdd', date: '2026-11-24', name: '見本商店 一号店', image: JPEG } })).status, 200);
  }
  const sixth = await call(day, { token: yamada, body: { action: 'photoAdd', date: '2026-11-24', name: '見本商店 一号店', image: JPEG } });
  assert.equal(sixth.status, 400);
  assert.match(sixth.data.error, /5枚まで/);

  // 消すと、ドライブではごみ箱へ・注意点からも外れる
  const del = await call(day, { token: suzuki, body: { action: 'photoDelete', date: '2026-11-24', name: '見本商店 一号店', id: first.photos[0] } });
  assert.equal(del.status, 200);
  assert.equal(del.data.stops[0].photos.length, 4);
  assert.equal(drive.files.get(first.photos[0]).trashed, true);
  assert.equal((await call(photo, { token: yamada, method: 'GET', url: `/api/photo?id=${first.photos[0]}` })).status, 404, '外した写真はもう見られない');
  assert.equal((await call(day, { token: suzuki, body: { action: 'photoDelete', date: '2026-11-24', name: '見本商店 一号店', id: first.photos[0] } })).status, 404);
});

test('写真：何枚かまとめて1回で送れる。シートとの往復は2回。上限を超えた分はドライブに残さない', sheetOnly, async () => {
  const { tab, drive } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const date = '2026-11-24';
  await call(day, { token: yamada, body: { action: 'save', date, items: LIST_A } });
  const sheetFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (...args) => { calls += 1; return sheetFetch(...args); };
  let three;
  try {
    three = await call(day, { token: yamada, body: { action: 'photoAdd', date, name: '見本食堂', images: [JPEG, JPEG, JPEG] } });
  } finally {
    globalThis.fetch = sheetFetch;
  }
  assert.equal(three.status, 200);
  assert.equal(three.data.added, 3);
  assert.equal(three.data.stops[1].photos.length, 3);
  assert.ok(calls <= 3, `ログインの確かめ＋2回まで（${calls}回）`);
  // 残り2枚のところに3枚：2枚だけ足し、1枚はごみ箱へ
  const more = await call(day, { token: yamada, body: { action: 'photoAdd', date, name: '見本食堂', images: [JPEG, JPEG, JPEG] } });
  assert.equal(more.data.added, 2);
  assert.equal(more.data.skipped, 1);
  assert.equal(more.data.stops[1].photos.length, 5);
  const live = [...drive.files.values()].filter((f) => !f.trashed && !f.isFolder);
  assert.equal(live.filter((f) => more.data.stops[1].photos.includes(f.id)).length, 5);
  assert.equal([...drive.files.values()].filter((f) => f.trashed).length >= 1, true, 'あふれた分はごみ箱');
  // もう空きが無ければ断り、置いたファイルも残さない
  const full = await call(day, { token: yamada, body: { action: 'photoAdd', date, name: '見本食堂', images: [JPEG] } });
  assert.equal(full.status, 400);
  assert.match(full.data.error, /5枚まで/);
  // 入力の確かめ
  assert.equal((await call(day, { token: yamada, body: { action: 'photoAdd', date, name: '見本商店 一号店', images: [] } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'photoAdd', date, name: '見本商店 一号店', images: [JPEG, 'data:text/plain;base64,AAAA'] } })).status, 400);
  assert.equal(tab('注意点').rows.find((r) => r[0] === '見本食堂')[5].split(',').length, 5);
});

test('写真のフォルダは ID で覚える：名前を変えても・同じ名前のフォルダがあっても、前の写真が見られる', async () => {
  const { drive, props } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  // v4 で名前で作ったフォルダがすでにある（ID はまだ覚えていない）
  const old = drive.createFolder('縁 野菜配送 写真');
  await call(day, { token: yamada, body: { action: 'save', date: '2026-11-24', items: LIST_A } });
  const added = await call(day, { token: yamada, body: { action: 'photoAdd', date: '2026-11-24', name: '見本食堂', image: JPEG } });
  const id = added.data.stops[1].photos[0];
  assert.equal(drive.files.get(id).parent, old, '名前で見つけた今のフォルダを使う');
  assert.equal(props.PHOTO_FOLDER_ID, old.getId(), 'その ID を覚える');

  // 名前を変える・同じ名前のフォルダをもう1つ作る → 前の写真も見られ、新しい写真も同じフォルダに入る
  old.name = '縁 写真（移動・改名した）';
  drive.createFolder('縁 野菜配送 写真');
  assert.equal((await call(photo, { token: yamada, method: 'GET', url: `/api/photo?id=${id}` })).status, 200);
  const again = await call(day, { token: yamada, body: { action: 'photoAdd', date: '2026-11-24', name: '見本食堂', image: JPEG } });
  assert.equal(drive.files.get(again.data.stops[1].photos[1]).parent, old);

  // フォルダをごみ箱に入れたら、作り直して覚え直す
  old.trashed = true;
  const third = await call(day, { token: yamada, body: { action: 'photoAdd', date: '2026-11-24', name: '見本食堂', image: JPEG } });
  const fresh = drive.files.get(third.data.stops[1].photos[2]).parent;
  assert.notEqual(fresh, old);
  assert.equal(props.PHOTO_FOLDER_ID, fresh.getId());
});

test('setupPhotos は、作る・消すの許可まで確かめる（足りなければ分かる文でエラー）', () => {
  const { context, drive } = loadAppsScript(USERS);
  context.setupPhotos();
  const files = [...drive.files.values()];
  assert.equal(files.length, 1, '試しのファイルを1つ作り');
  assert.equal(files[0].trashed, true, 'すぐごみ箱に移す');

  // 「見るだけ」の許可だと、作るところで止まる
  const folder = files[0].parent;
  folder.createFile = () => { throw new Error('You do not have permission to call DriveApp.Folder.createFile.'); };
  assert.throws(() => context.setupPhotos(), /作る許可がありません。デプロイした人のアカウント.*すべてのファイルの表示、編集、作成、削除/s);
});

test('スクリプトの設定に、使う許可（このシート・ドライブ）を書いている', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../apps-script/appsscript.json', import.meta.url), 'utf8'));
  // これまで自動で許可されていた範囲と同じ（増やすと許可の押し直しが要り、その間アプリが止まる）
  assert.deepEqual(manifest.oauthScopes, [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/drive',
  ]);
  assert.equal(manifest.webapp.executeAs, 'USER_DEPLOYING');
});

test('写真：形の違うもの・大きすぎるもの・フォルダの外のファイルは断る', async () => {
  const { drive, context } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  await call(day, { token: yamada, body: { action: 'save', date: '2026-11-24', items: LIST_A } });
  const bad = (image) => call(day, { token: yamada, body: { action: 'photoAdd', date: '2026-11-24', name: '見本食堂', image } });
  assert.equal((await bad('data:text/html;base64,PGh0bWw+')).status, 400);
  assert.equal((await bad('not a photo')).status, 400);
  assert.equal((await bad(`data:image/jpeg;base64,${'A'.repeat(2_000_004)}`)).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'photoAdd', date: '2026-11-24', name: '', image: JPEG } })).status, 400);

  // シート側でも、写真のフォルダの外のファイルは読めない・消せない
  const outside = drive.outsideFile();
  const run = (ops) => JSON.parse(context.doPost({ postData: { contents: JSON.stringify({ token: TOKEN, code: '1111', action: 'run', ops }) } }));
  run([{ op: 'filePut', mime: 'image/jpeg', data: 'QUJD' }]); // フォルダを作る
  assert.equal(run([{ op: 'fileGet', id: outside.getId() }]).error, 'admin');
  assert.equal(run([{ op: 'fileDelete', id: outside.getId() }]).error, 'admin');
  assert.equal(run([{ op: 'filePut', mime: 'text/html', data: 'QUJD' }]).error, 'mime');
  // API でも、注意点に付いていない ID は見せない
  assert.equal((await call(photo, { token: yamada, method: 'GET', url: `/api/photo?id=${outside.getId()}` })).status, 404);
  assert.equal((await call(photo, { token: yamada, method: 'GET', url: '/api/photo?id=bad' })).status, 400);
});

test('シートのスクリプトが古いと、貼り直しを頼む文を返す', sheetOnly, async () => {
  const { context } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const real = context.doPost;
  context.doPost = (e) => (JSON.parse(e.postData.contents).action === 'run' ? JSON.stringify({ ok: false, error: 'action' }) : real(e));
  const res = await call(day, { token: yamada, body: { action: 'note', date: '2026-11-24', name: 'x', text: 'y' } });
  assert.equal(res.status, 502);
  assert.match(res.data.error, /貼り直し/);
});

test('まとめて完了：選んだ配送先を1回で完了にする', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const date = '2026-11-24';
  const saved = await call(day, { token: yamada, body: { action: 'save', date, items: LIST_A } });
  const [a, b, c] = saved.data.stops;
  const res = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [a.id, c.id, a.id] } });
  assert.equal(res.status, 200);
  assert.equal(res.data.missing, 0);
  assert.deepEqual(res.data.stops.map((s) => Boolean(s.doneAt)), [true, false, true, false]);
  assert.equal(res.data.stops[2].doneBy, '山田');
  assert.equal(tab('配送').rows.length, 1 + 4, '行は増えない');

  // 見つからない ID が混ざっても、見つかった分は完了にして数を返す
  const partial = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [b.id, 'nothere1'] } });
  assert.equal(partial.data.missing, 1);
  assert.equal(partial.data.stops[1].doneAt !== '', true);
  // ほかの日の ID は完了にしない
  assert.equal((await call(day, { token: yamada, body: { action: 'doneMany', date: '2026-11-25', ids: [a.id] } })).status, 404);
  // まとめて取り消す
  const undo = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [a.id, c.id], done: false } });
  assert.equal(undo.status, 200);
  assert.deepEqual(undo.data.stops.map((s) => s.doneAt === ''), [true, false, true, true]);
  assert.equal(undo.data.stops[0].doneBy, '');
  assert.equal((await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [] } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'doneMany', date, ids: ['bad id!'] } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'doneMany', date, ids: Array.from({ length: 51 }, (u, i) => `id${100000 + i}`) } })).status, 400);
});

test('鍵：備考・注意点の言葉で自動で印が付き、手で付け外しすると次の日も効く', async () => {
  assert.equal(route.looksLocked('9時まで キーボックス 0000'), true);
  assert.equal(route.looksLocked('', '鍵あり'), true);
  assert.equal(route.looksLocked('セコム解除してから'), true);
  assert.equal(route.looksLocked('扉前に置き配可', ''), false);

  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const suzuki = await signIn('3333');
  const date = '2026-11-24';
  const saved = await call(day, { token: yamada, body: { action: 'save', date, items: LIST_A } });
  assert.deepEqual(saved.data.stops.map((s) => s.lock), [true, false, false, false], 'キーボックスの店だけ自動で印');
  assert.equal(saved.data.stops[0].lockMark, '');

  // 注意点に「鍵」と書くと印が付く
  const noted = await call(day, { token: yamada, body: { action: 'note', date, name: '見本食堂', text: '鍵は裏口のポスト' } });
  assert.equal(noted.data.stops[1].lock, true);

  // 手で外す・付ける（次の日・別の人にも効く。注意点の文は消えない）
  const off = await call(day, { token: yamada, body: { action: 'lockMark', date, name: '見本食堂', value: 'なし' } });
  assert.equal(off.status, 200);
  assert.equal(off.data.stops[1].lock, false);
  assert.equal(off.data.stops[1].lockMark, 'なし');
  assert.equal(off.data.stops[1].caution, '鍵は裏口のポスト');
  const on = await call(day, { token: yamada, body: { action: 'lockMark', date, name: '見本ビル 2F', value: 'あり' } });
  assert.equal(on.data.stops[3].lock, true);
  const row = tab('注意点').rows.find((r) => r[1] === '見本ビル 2F');
  assert.equal(row[tab('注意点').rows[0].indexOf('鍵')], 'あり');
  assert.equal(row[2], '', '注意点の文は空のまま');

  const next = await call(day, { token: suzuki, body: { action: 'save', date: '2026-11-26', items: LIST_A } });
  assert.deepEqual(next.data.stops.map((s) => s.lock), [true, false, false, true]);
  // 自動に戻す
  const auto = await call(day, { token: suzuki, body: { action: 'lockMark', date: '2026-11-26', name: '見本食堂', value: '' } });
  assert.equal(auto.data.stops[1].lock, true);
  assert.equal(auto.data.stops[1].lockMark, '');

  assert.equal((await call(day, { token: yamada, body: { action: 'lockMark', date, name: '見本食堂', value: 'はい' } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'lockMark', date, name: ' ', value: 'あり' } })).status, 400);
});

test('鍵：施錠した印つきで完了にすると時刻が残り、取り消すと消える（まとめて完了も）', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const date = '2026-11-24';
  const saved = await call(day, { token: yamada, body: { action: 'save', date, items: LIST_A } });
  const [a, b, c, d] = saved.data.stops;
  const done = await call(day, { token: yamada, body: { action: 'done', date, id: a.id, locked: true } });
  assert.match(done.data.stops[0].lockAt, /^\d{2}:\d{2}$/);
  assert.deepEqual(tab('配送').rows[0].slice(-3), ['施錠確認', '個数', '積み込み']);
  const undo = await call(day, { token: yamada, body: { action: 'done', date, id: a.id, done: false, locked: true } });
  assert.equal(undo.data.stops[0].lockAt, '');
  assert.equal(undo.data.stops[0].doneAt, '');

  const many = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [a.id, b.id, c.id], lockedIds: [a.id, d.id] } });
  assert.deepEqual(many.data.stops.map((s) => Boolean(s.lockAt)), [true, false, false, false], '選んでいない店には付けない');
  const back = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [a.id], done: false } });
  assert.equal(back.data.stops[0].lockAt, '');
});

test('戻り時間の予測：Google の道路の所要時間 → 使えなければ距離からの目安', async () => {
  // 決まった計算：直線 10km → 回り道 1.3 倍・20km/h で 39 分
  assert.equal(etaDomain.roughMinutes(10), 39);
  assert.equal(etaDomain.roughMinutes(0.1), 5, '最低 5 分');
  assert.ok(Math.abs(etaDomain.distanceKm({ lat: 35.792, lng: 139.65361 }, { lat: 35.792, lng: 139.76361 }) - 9.93) < 0.05);
  assert.equal(etaDomain.isPoint({ lat: 0, lng: 0 }), false);

  loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const sheetFetch = globalThis.fetch;
  const sent = [];
  let reply = { ok: true, json: { routes: [{ duration: '1505s', distanceMeters: 8123 }] } };
  globalThis.fetch = async (target, options = {}) => {
    if (String(target).startsWith('https://routes.googleapis.com/')) {
      sent.push({ headers: options.headers, body: JSON.parse(options.body) });
      return { ok: reply.ok, status: reply.ok ? 200 : 403, json: async () => reply.json };
    }
    return sheetFetch(target, options);
  };
  const here = { lat: 35.75, lng: 139.7 };
  try {
    // キーが無いときは距離からの目安
    delete process.env.GOOGLE_ROUTES_KEY;
    const rough = await call(eta, { token: yamada, body: here });
    assert.equal(rough.status, 200);
    assert.equal(rough.data.source, 'distance');
    assert.equal(rough.data.minutes, etaDomain.roughMinutes(etaDomain.distanceKm(here, etaDomain.DEPARTURE_POINT)));
    assert.equal(sent.length, 0);
    // 住所だけでキーも無いときは予測できない
    assert.equal((await call(eta, { token: yamada, body: { from: '東京都見本' } })).data.minutes, null);

    process.env.GOOGLE_ROUTES_KEY = 'test-routes-key';
    const road = await call(eta, { token: yamada, body: here });
    assert.deepEqual(road.data, { minutes: 26, source: 'road', km: 8.1 });
    assert.equal(sent[0].body.routingPreference, 'TRAFFIC_AWARE', '渋滞の予測込み');
    assert.deepEqual(sent[0].body.destination.location.latLng, { latitude: 35.792, longitude: 139.65361 });
    assert.equal(sent[0].headers['X-Goog-Api-Key'], 'test-routes-key');
    assert.ok(!JSON.stringify(road.data).includes('test-routes-key'), 'キーは画面へ返さない');
    // 位置が無ければ住所から
    const byAddress = await call(eta, { token: yamada, body: { from: '東京都板橋区見本1-1' } });
    assert.equal(byAddress.data.source, 'road');
    assert.deepEqual(sent[1].body.origin, { address: '東京都板橋区見本1-1' });
    // Google が断ったら距離からの目安に切り替える
    reply = { ok: false, json: { error: { status: 'PERMISSION_DENIED' } } };
    assert.equal((await call(eta, { token: yamada, body: here })).data.source, 'distance');

    assert.equal((await call(eta, { token: yamada, body: {} })).status, 400);
    assert.equal((await call(eta, { body: here })).status, 401);
  } finally {
    delete process.env.GOOGLE_ROUTES_KEY;
    globalThis.fetch = sheetFetch;
  }
});

test('行き先の位置：Google マップのリンクで直すと、道案内がその位置へ向かい、次の日も効く', async () => {
  assert.equal(route.parsePin(' 35.708461, 139.733663 '), '35.708461,139.733663');
  assert.equal(route.parsePin('３５.７０８４６１，１３９.７３３６６３'.replace('，', ',')), '35.708461,139.733663');
  assert.equal(route.parsePin('0,0'), '');
  assert.equal(route.pinFromMapsUrl('https://maps.google.com/?q=35.708461,139.733663&entry=gps'), '35.708461,139.733663');
  assert.equal(route.pinFromMapsUrl('https://www.google.com/maps/place/%E8%A6%8B%E6%9C%AC/@35.7,139.7,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x0!8m2!3d35.708461!4d139.733663'), '35.708461,139.733663');
  assert.equal(route.pinFromMapsUrl('https://example.com/?q=35.7,139.7'), '', 'Google 以外は読まない');
  assert.equal(route.isShortMapsUrl('https://goo.gl/maps/abc'), true);
  assert.equal(route.isShortMapsUrl('https://evil.example/maps/abc'), false);

  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const date = '2026-11-24';
  await call(day, { token: yamada, body: { action: 'save', date, items: LIST_A } });

  const sheetFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (target, options = {}) => {
    if (String(target).startsWith('https://goo.gl/')) {
      asked.push(String(target));
      return { status: 302, headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://maps.google.com/?q=35.708461,139.733663&entry=gps' : null) } };
    }
    return sheetFetch(target, options);
  };
  try {
    const set = await call(day, { token: yamada, body: { action: 'pin', date, name: '見本食堂', value: 'https://goo.gl/maps/9awExample?g_st=ac' } });
    assert.equal(set.status, 200);
    assert.equal(asked.length, 1);
    const shop = set.data.stops[1];
    assert.equal(shop.pin, '35.708461,139.733663');
    assert.ok(shop.mapUrl.includes('destination=35.708461%2C139.733663'), '道案内は位置へ');
    assert.ok(set.data.routes[0].url.includes('35.708461%2C139.733663'), 'まとめての道案内も位置を通る');
    assert.equal(shop.address, '東京都豊島区見本２丁目２−２', '住所はそのまま');
    const row = tab('注意点').rows.find((r) => r[1] === '見本食堂');
    assert.equal(row[tab('注意点').rows[0].indexOf('位置')], '35.708461,139.733663');
  } finally {
    globalThis.fetch = sheetFetch;
  }
  // 次の日も効く
  const next = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-26', items: LIST_A } });
  assert.ok(next.data.stops[1].mapUrl.includes('35.708461'));
  // 住所に戻す
  const back = await call(day, { token: yamada, body: { action: 'pin', date: '2026-11-26', name: '見本食堂', value: '' } });
  assert.equal(back.data.stops[1].pin, '');
  assert.ok(back.data.stops[1].mapUrl.includes(encodeURIComponent('東京都豊島区')));
  // 読めないものは断る
  assert.equal((await call(day, { token: yamada, body: { action: 'pin', date, name: '見本食堂', value: 'https://example.com/x' } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'pin', date, name: '見本食堂', value: '35.7,139.7' } })).status, 200, '緯度,経度 はそのまま');
});

test('並び順：入れ替えた順番を便ごとの標準として覚え、次に読み込むと同じ順に並ぶ', async () => {
  // 標準に載った店どうしだけ、元の枠の中で並べ替える（ほかの店・ほかの便は動かさない）
  const k = (n) => n;
  const list = [{ run: '2便', name: 'A' }, { run: '2便', name: 'X' }, { run: '2便', name: 'B' }, { run: '2便', name: 'C' }, { run: '1便', name: 'B' }];
  const out = dayDomain.applySavedOrder(list, [{ key: 'コース表|2便', list: ['C', 'B', 'A'] }], 'コース表', k);
  assert.deepEqual(out.map((s) => `${s.run}${s.name}`), ['2便C', '2便X', '2便B', '2便A', '1便B']);
  assert.deepEqual(dayDomain.applySavedOrder(list, [], 'コース表', k), list);

  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const saved = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-24', course: 'コース表', items: LIST_A } });
  assert.deepEqual(saved.data.stops.map((s) => `${s.run}${s.name}`), ['1便見本商店 一号店', '1便見本食堂', '2便見本ビル 1F', '2便見本ビル 2F']);
  const [a, b, c, d] = saved.data.stops;

  // 2便の中で入れ替える
  const moved = await call(day, { token: yamada, body: { action: 'move', date: '2026-11-24', id: d.id, dir: -1 } });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.savedOrder, 'コース表の2便');
  assert.deepEqual(moved.data.stops.map((s) => s.name), ['見本商店 一号店', '見本食堂', '見本ビル 2F', '見本ビル 1F']);
  assert.deepEqual(moved.data.stops.map((s) => s.no), [1, 2, 3, 4]);
  const row = tab('並び順').rows[1];
  assert.equal(row[0], 'コース表|2便');
  assert.equal(row[3], '見本ビル2f\n見本ビル1f');
  // 便をまたいでは動かせない
  assert.equal((await call(day, { token: yamada, body: { action: 'move', date: '2026-11-24', id: moved.data.stops[2].id, dir: -1 } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'move', date: '2026-11-24', id: a.id, dir: -1 } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'move', date: '2026-11-24', id: b.id, dir: 0 } })).status, 400);

  // 別の日に同じコースの PDF を読み込むと、標準の順番になる
  const next = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-26', course: 'コース表', items: LIST_A } });
  assert.deepEqual(next.data.stops.map((s) => s.name), ['見本商店 一号店', '見本食堂', '見本ビル 2F', '見本ビル 1F']);
  assert.equal(next.data.reordered, 2, '標準で位置が変わった店の数を返す');
  // PDF の順番のまま（標準を当てない）に戻せる。標準はそのまま
  const raw = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-26', course: 'コース表', items: LIST_A, pdfOrder: true } });
  assert.deepEqual(raw.data.stops.map((s) => s.name), ['見本商店 一号店', '見本食堂', '見本ビル 1F', '見本ビル 2F']);
  assert.equal(raw.data.reordered, 0);
  assert.equal(tab('並び順').rows.length, 2, '標準は消さない');
  // ほかのコースには当てない
  const other = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-27', course: '日曜コース', items: LIST_A } });
  assert.deepEqual(other.data.stops.map((s) => s.name), ['見本商店 一号店', '見本食堂', '見本ビル 1F', '見本ビル 2F']);
  assert.ok(c);
});

test('全部完了で終了を自動で記録し、完了を戻すと消す（終了ボタンの代わり）', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const date = '2026-11-24';
  const saved = await call(day, { token: yamada, body: { action: 'save', date, items: LIST_A } });
  const [a, b, c, d] = saved.data.stops;
  await call(nittou, { token: yamada, body: { kind: 'start', date } });
  const part = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [a.id, b.id, c.id] } });
  assert.equal(part.data.ended, undefined, 'まだ残りがある');
  const last = await call(day, { token: yamada, body: { action: 'done', date, id: d.id } });
  assert.match(last.data.ended, /^\d{2}:\d{2}$/);
  const pays = () => tab('日当').rows;
  const head = pays()[0];
  const row = pays()[1];
  assert.equal(row[head.indexOf('終了')], last.data.ended);
  assert.ok(row[head.indexOf('出発')], '出発は残す');
  assert.equal(row[head.indexOf('完了件数')], '4');
  // 戻すと終了を消す（行は増えない）
  const undo = await call(day, { token: yamada, body: { action: 'done', date, id: b.id, done: false } });
  assert.equal(undo.data.endCleared, true);
  assert.equal(pays()[1][head.indexOf('終了')], '');
  assert.equal(pays()[1][head.indexOf('完了件数')], '3');
  assert.equal(pays().length, 2);
  // まとめて完了で全部終わっても記録する
  const again = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [b.id] } });
  assert.ok(again.data.ended);
  // 残りがあるところで戻しても、何もしない
  await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [a.id, b.id], done: false } });
  const more = await call(day, { token: yamada, body: { action: 'done', date, id: c.id, done: false } });
  assert.equal(more.data.endCleared, undefined);

  // 出発を押していなくても、全部完了で日当の行を作る
  const suzuki = await signIn('3333');
  const s2 = await call(day, { token: suzuki, body: { action: 'save', date: '2026-11-25', items: LIST_B } });
  const all = await call(day, { token: suzuki, body: { action: 'doneMany', date: '2026-11-25', ids: s2.data.stops.map((x) => x.id) } });
  assert.ok(all.data.ended);
  const r2 = pays().find((r) => r[0] === '2026-11-25|鈴木');
  assert.equal(r2[head.indexOf('終了')], all.data.ended);
});

test('同じ日に別のコース：別の人が別のコースを読み込んでも、それぞれのリストが残り、完了・終了もコースごと', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const suzuki = await signIn('3333');
  const date = '2026-11-24'; // 火曜（曜日のコースはコース表）
  const a = await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  const b = await call(day, { token: suzuki, body: { action: 'save', date, course: '水曜コース', items: LIST_B } });
  assert.equal(b.data.course, '水曜コース');
  assert.deepEqual(b.data.stops.map((s) => s.name), ['見本パン', '見本園 保育園', '見本園 レストラン', '見本バーガー']);
  assert.deepEqual(b.data.listed, ['コース表', '水曜コース']);
  assert.equal(tab('配送').rows.length, 1 + 4 + 4, '先に読み込んだコースは消えない');

  // コースを指定して開く。指定が無ければ曜日のコース
  const getA = await call(day, { token: suzuki, method: 'GET', url: `/api/day?date=${date}` });
  assert.equal(getA.data.course, 'コース表');
  assert.deepEqual(getA.data.stops.map((s) => s.id), a.data.stops.map((s) => s.id));
  const getB = await call(day, { token: yamada, method: 'GET', url: `/api/day?date=${date}&course=${encodeURIComponent('水曜コース')}` });
  assert.equal(getB.data.stops.length, 4);
  // 端末で最後に選んだコース（prefer）を開く。その日にほかのコースのリストがあっても、自分のコースが開く
  const pref = await call(day, { token: suzuki, method: 'GET', url: `/api/day?date=${date}&prefer=${encodeURIComponent('水曜コース')}` });
  assert.equal(pref.data.course, '水曜コース');
  const noList = await call(day, { token: suzuki, method: 'GET', url: `/api/day?date=${date}&prefer=${encodeURIComponent('日曜コース')}` });
  assert.equal(noList.data.course, '日曜コース', 'ほかのコースが先に読み込まれていても、いつものコースが開く');
  assert.deepEqual(noList.data.stops, []);
  assert.deepEqual(noList.data.listed, ['コース表', '水曜コース']);
  const odd = await call(day, { token: suzuki, method: 'GET', url: `/api/day?date=${date}&prefer=${encodeURIComponent('無いコース')}` });
  assert.equal(odd.data.course, 'コース表', '一覧に無いコースは使わない');
  // その日にまだリストが1つも無い日は、端末で最後に選んだコースを開く（曜日の決まりより優先。一覧に無いコースは使わない）
  const empty = await call(day, { token: suzuki, method: 'GET', url: `/api/day?date=2026-12-01&prefer=${encodeURIComponent('日曜コース')}` });
  assert.equal(empty.data.course, '日曜コース');
  assert.deepEqual(empty.data.stops, []);
  const unknown = await call(day, { token: suzuki, method: 'GET', url: `/api/day?date=2026-12-01&prefer=${encodeURIComponent('無いコース')}` });
  assert.equal(unknown.data.course, 'コース表');
  // その日にほかのコースにだけリストがあれば、そのコースを開く
  await call(day, { token: suzuki, body: { action: 'save', date: '2026-11-27', course: '日曜コース', items: LIST_B } });
  assert.equal((await call(day, { token: yamada, method: 'GET', url: '/api/day?date=2026-11-27' })).data.course, '日曜コース');

  // 完了は、その配送先のコースの画面で返る。番号もコースごと
  const d1 = await call(day, { token: suzuki, body: { action: 'done', date, id: b.data.stops[0].id } });
  assert.equal(d1.data.course, '水曜コース');
  assert.deepEqual(d1.data.stops.map((s) => s.no), [1, 2, 3, 4]);
  // 急な追加・読み込み直しも、そのコースだけ
  const add = await call(day, { token: suzuki, body: { action: 'add', date, course: '水曜コース', stop: { id: 'addwed01', name: '見本追加', address: '東京都見本' } } });
  assert.equal(add.data.stops.length, 5);
  const again = await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  assert.equal(again.data.stops.length, 4);
  assert.equal((await call(day, { token: suzuki, method: 'GET', url: `/api/day?date=${date}&course=${encodeURIComponent('水曜コース')}` })).data.stops.length, 5, 'ほかのコースの追加・完了は残る');

  // 全部完了で終了は、そのコースを全部終えた人に入る（もう一方のコースが残っていても）
  const rest = add.data.stops.filter((s) => !s.doneAt).map((s) => s.id);
  const end = await call(day, { token: suzuki, body: { action: 'doneMany', date, ids: rest } });
  assert.ok(end.data.ended);
  const pays = tab('日当').rows;
  const head = pays[0];
  const row = pays.find((r) => r[0] === `${date}|鈴木`);
  assert.equal(row[head.indexOf('コース')], '水曜コース');
  assert.equal(row[head.indexOf('予定件数')], '5');
  assert.equal(row[head.indexOf('完了件数')], '5');
  // 日当の出発の件数も、そのコースの分
  const start = await call(nittou, { token: yamada, body: { kind: 'start', date, course: 'コース表' } });
  assert.equal(start.data.pay.planned, 4);
  assert.equal(start.data.pay.course, 'コース表');
});

test('コースの一覧はシートの「コース」タブ：足したコースを選んで読み込め、曜日で自動で選ばれる', async () => {
  // 決まった計算：タブが無ければ今までの3つ。曜日は「月火」のように書く。同じ曜日は上の行
  const none = route.courseBook([]);
  assert.deepEqual(none.names, ['コース表', '水曜コース', '日曜コース']);
  assert.equal(none.forDate('2026-11-25'), '水曜コース');
  const book = route.courseBook([
    { コース: 'コース表', 曜日: '月火木金土' }, { コース: '水曜コース', 曜日: '水' }, { コース: '日曜コース', 曜日: '日' },
    { コース: '新宿コース', 曜日: '火' }, { コース: '臨時便', 曜日: '' }, { コース: ' ', 曜日: '月' }, { コース: 'コース表', 曜日: '日' },
  ]);
  assert.deepEqual(book.names, ['コース表', '水曜コース', '日曜コース', '新宿コース', '臨時便']);
  assert.equal(book.forDate('2026-11-24'), 'コース表', '火曜は上の行のコース表');
  assert.equal(book.has('臨時便'), true);
  assert.equal(book.has('ない'), false);

  const { context, tab } = loadAppsScript(USERS);
  runDirect(context, '9999', [{ op: 'upsert', tab: 'コース', header: ['コース', '曜日'], rows: [
    { コース: 'コース表', 曜日: '月火木金土' }, { コース: '水曜コース', 曜日: '水' }, { コース: '日曜コース', 曜日: '日' }, { コース: '新宿コース', 曜日: '' },
  ] }]);
  const yamada = await signIn('1111');
  const suzuki = await signIn('3333');
  const date = '2026-11-24';
  const first = await call(day, { token: yamada, method: 'GET', url: `/api/day?date=${date}` });
  assert.deepEqual(first.data.courses, ['コース表', '水曜コース', '日曜コース', '新宿コース']);
  assert.equal(first.data.course, 'コース表');
  // 足したコースに読み込める（コース表と並行して）
  await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  const shinjuku = await call(day, { token: suzuki, body: { action: 'save', date, course: '新宿コース', items: LIST_B } });
  assert.equal(shinjuku.data.course, '新宿コース');
  assert.deepEqual(shinjuku.data.listed, ['コース表', '新宿コース']);
  assert.equal(tab('配送').rows.filter((r) => r[2] === '新宿コース').length, 4);
  const start = await call(nittou, { token: suzuki, body: { kind: 'start', date, course: '新宿コース' } });
  assert.equal(start.data.pay.course, '新宿コース');
  assert.equal(start.data.pay.planned, 4);
  // 一覧に無いコース名は、曜日のコースとして扱う
  const odd = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-26', course: 'ないコース', items: LIST_A } });
  assert.equal(odd.data.course, 'コース表');
  // 一覧から外しても、その日に読み込んだリストは開ける
  runDirect(context, '9999', [{ op: 'replace', tab: 'コース', header: ['コース', '曜日'], where: { コース: '新宿コース' }, rows: [] }]);
  const after = await call(day, { token: suzuki, method: 'GET', url: `/api/day?date=${date}&course=${encodeURIComponent('新宿コース')}` });
  assert.equal(after.data.course, '新宿コース');
  assert.equal(after.data.stops.length, 4);
  assert.deepEqual(after.data.courses, ['コース表', '水曜コース', '日曜コース', '新宿コース']);
});

test('左に見出しの無い店名の列があり、住所の列が広いリストでも、店名に左の列の文字が混ざらない', () => {
  // 会社名の列が狭く住所の列が広い形（左の列は店名の控え。長い名前は2つのかけらに分かれて会社名の列の近くまでのびる）
  const H2 = { name: 238, addr: 457, note: 683 };
  const items = [cell(H2.name, 62, '会社名'), cell(H2.addr, 62, '住所'), cell(H2.note, 62, '備考')];
  const rows = [
    { y: 80, left: [['見本保育園', 60]], name: '見本保育園', addr: '〒173-0000 東京都板橋区見本1-1' },
    { y: 90, left: [['見本はんばーぐのお店', 43], ['みほん', 143]], name: '見本はんばーぐのお店 みほん', addr: '〒150-0000 東京都渋谷区見本2-2', note: '10時まで' },
    { y: 100, left: [['見本マルヰ', 70]], name: '見本マルヰ', addr: '〒150-0000 東京都渋谷区見本3-3' },
  ];
  for (const r of rows) {
    for (const [text, x] of r.left) items.push(item(x, r.y, text, text === 'みほん' ? 21 : text.length * 6));
    items.push(cell(H2.name, r.y, r.name), cell(H2.addr, r.y, r.addr));
    if (r.note) items.push(cell(H2.note, r.y, r.note));
  }
  const parsed = route.parseListItems(items);
  assert.deepEqual(parsed.stops.map((x) => x.name), ['見本保育園', '見本はんばーぐのお店 みほん', '見本マルヰ']);
  assert.equal(parsed.stops[1].note, '10時まで');
});

test('取り込む前の確かめ：同じ PDF がほかのコースに入っている・選んだコースに別のリストがある、を知らせる。開くのは自分のコース', async () => {
  loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const suzuki = await signIn('3333');
  const date = '2026-11-24';
  // 何も無ければ知らせない
  const empty = await call(day, { token: yamada, body: { action: 'preview', items: LIST_A, date, course: 'コース表' } });
  assert.deepEqual(empty.data.others, []);
  assert.equal(empty.data.current, null);
  assert.equal(empty.data.course, 'コース表');
  await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  // 同じ PDF を別のコースに入れようとすると、もう入っているコースを知らせる
  const dup = await call(day, { token: suzuki, body: { action: 'preview', items: LIST_A, date, course: '水曜コース' } });
  assert.deepEqual(dup.data.others, [{ course: 'コース表', count: 4, same: 4 }]);
  assert.equal(dup.data.current, null);
  // 別の PDF を同じコースに入れようとすると、もう入っているリストを知らせる（完了した人も）
  const s1 = await call(day, { token: yamada, method: 'GET', url: `/api/day?date=${date}` });
  await call(day, { token: yamada, body: { action: 'done', date, id: s1.data.stops[0].id } });
  const other = await call(day, { token: suzuki, body: { action: 'preview', items: LIST_B, date, course: 'コース表' } });
  assert.deepEqual(other.data.others, []);
  assert.deepEqual(other.data.current, { count: 4, same: 0, done: 1, doneBy: ['山田'] });
  // 日付が無い preview は今まで通り
  assert.equal((await call(day, { token: yamada, body: { action: 'preview', items: LIST_A } })).data.others, undefined);

  // 鈴木さんが水曜コースで出発すると、コースを指定せずに開いても水曜コース
  await call(day, { token: suzuki, body: { action: 'save', date, course: '水曜コース', items: LIST_B } });
  await call(nittou, { token: suzuki, body: { kind: 'start', date, course: '水曜コース' } });
  assert.equal((await call(day, { token: suzuki, method: 'GET', url: `/api/day?date=${date}` })).data.course, '水曜コース');
  assert.equal((await call(day, { token: yamada, method: 'GET', url: `/api/day?date=${date}` })).data.course, 'コース表');
});

test('配送先を消す：1件でもまとめてでも消せて、番号を振り直す。完了済み・ほかのコースは消さない', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const date = '2026-11-24';
  const saved = await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  await call(day, { token: yamada, body: { action: 'save', date, course: '水曜コース', items: LIST_B } });
  const [a, b, c, d] = saved.data.stops;
  await call(day, { token: yamada, body: { action: 'done', date, id: a.id } });

  const one = await call(day, { token: yamada, body: { action: 'remove', date, ids: [c.id] } });
  assert.equal(one.status, 200);
  assert.equal(one.data.removed, 1);
  assert.equal(one.data.course, 'コース表');
  assert.deepEqual(one.data.stops.map((s) => `${s.no}${s.name}`), ['1見本商店 一号店', '2見本食堂', '3見本ビル 2F']);
  assert.equal(one.data.stops[0].doneAt !== '', true, '完了はそのまま');
  // 完了済みは消さない（混ざっていれば、ほかだけ消して数を返す）
  assert.equal((await call(day, { token: yamada, body: { action: 'remove', date, ids: [a.id] } })).status, 400);
  const many = await call(day, { token: yamada, body: { action: 'remove', date, ids: [a.id, b.id] } });
  assert.equal(many.data.removed, 1);
  assert.equal(many.data.skippedDone, 1);
  // 残りが全部完了になれば終了も記録する
  const last = await call(day, { token: yamada, body: { action: 'remove', date, ids: [d.id] } });
  assert.deepEqual(last.data.stops.map((s) => s.name), ['見本商店 一号店']);
  assert.ok(last.data.ended);
  // ほかのコースはそのまま
  assert.equal(tab('配送').rows.filter((r) => r[2] === '水曜コース').length, 4);
  assert.equal(tab('配送').rows.filter((r) => r[2] === 'コース表').length, 1);
  // 入力の確かめ
  assert.equal((await call(day, { token: yamada, body: { action: 'remove', date, ids: [] } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'remove', date, ids: ['nothere1'] } })).status, 404);
});

test('急な追加：「何番目」で入れられ、PDF を読み込む前に足しても読み込み後に同じ位置に残る。番号を指定して一度に動かせる', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const date = '2026-11-24';
  // PDF を読み込む前に 1 番目へ足す
  const pre = await call(day, { token: yamada, body: { action: 'add', date, course: 'コース表', at: '１', stop: { id: 'add00009', name: '見本 保育園', address: '東京都見本' } } });
  assert.equal(pre.status, 200);
  assert.deepEqual(pre.data.stops.map((s) => s.name), ['見本 保育園']);
  const saved = await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  assert.deepEqual(saved.data.stops.map((s) => s.name), ['見本 保育園', '見本商店 一号店', '見本食堂', '見本ビル 1F', '見本ビル 2F'], '最後に回さない');
  assert.equal(saved.data.stops[0].run, '1便');
  // 何番目に入れる（3 番目）
  const third = await call(day, { token: yamada, body: { action: 'add', date, at: 3, stop: { id: 'add00010', name: '見本 三番', address: '東京都見本' } } });
  assert.equal(third.data.stops[2].name, '見本 三番');
  assert.equal(third.data.stops[2].run, '1便');

  // 番号を指定して一度に動かす（2便の店を 2便の先頭へ：便の外へは出ない）
  const last = third.data.stops.at(-1);
  assert.equal(last.run, '2便');
  const jump = await call(day, { token: yamada, body: { action: 'move', date, id: last.id, to: 1 } });
  assert.equal(jump.status, 200);
  assert.equal(jump.data.movedTo, 5, '2便の先頭（5番）で止まる');
  assert.deepEqual(jump.data.stops.map((s) => s.name), ['見本 保育園', '見本商店 一号店', '見本 三番', '見本食堂', '見本ビル 2F', '見本ビル 1F']);
  assert.deepEqual(jump.data.stops.map((s) => s.no), [1, 2, 3, 4, 5, 6]);
  // 1便の中で 4 番 → 1 番
  const top = await call(day, { token: yamada, body: { action: 'move', date, id: jump.data.stops[3].id, to: '１' } });
  assert.deepEqual(top.data.stops.slice(0, 4).map((s) => s.name), ['見本食堂', '見本 保育園', '見本商店 一号店', '見本 三番']);
  assert.equal(tab('並び順').rows.find((r) => r[0] === 'コース表|1便')[3].split('\n')[0], '見本食堂', '標準として覚える');
  assert.equal((await call(day, { token: yamada, body: { action: 'move', date, id: last.id, to: 0 } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'add', date, at: 0, stop: { id: 'add00011', name: 'x', address: 'y' } } })).status, 400);
});

test('急な追加の候補：これまでに入った店を1つずつ・新しい日の住所と備考で返す（住所が「不明」ならほかの日の住所）', async () => {
  // 決まった計算
  const book = dayDomain.placeBook([
    { date: '2026-11-20', name: '見本 保育園', address: '東京都見本1-1', note: '裏口' },
    { date: '2026-12-02', name: '見本　保育園', address: '不明', note: '教えてもらう' },
    { date: '2026-12-01', name: '見本食堂', address: '東京都見本2-2', note: '' },
  ], route.placeKey);
  assert.deepEqual(book, [
    { name: '見本　保育園', address: '東京都見本1-1', note: '教えてもらう' },
    { name: '見本食堂', address: '東京都見本2-2', note: '' },
  ]);

  loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const suzuki = await signIn('3333');
  await call(day, { token: yamada, body: { action: 'save', date: '2026-11-24', items: LIST_A } });
  await call(day, { token: yamada, body: { action: 'add', date: '2026-11-24', stop: { id: 'add00021', name: 'みどり見本保育園', address: '東京都見本区1-2-3', note: '門の横' } } });
  const got = await call(day, { token: suzuki, method: 'GET', url: '/api/day?places=1' });
  assert.equal(got.status, 200);
  const hit = got.data.places.find((p) => p.name === 'みどり見本保育園');
  assert.deepEqual(hit, { name: 'みどり見本保育園', address: '東京都見本区1-2-3', note: '門の横' }, 'ほかの人にも候補に出る');
  assert.ok(got.data.places.some((p) => p.name === '見本食堂'), '配送リストで入った店も候補');
  assert.equal(new Set(got.data.places.map((p) => route.placeKey(p.name))).size, got.data.places.length, '同じ店は1つ');
  assert.equal((await call(day, { method: 'GET', url: '/api/day?places=1' })).status, 401);
});

test('配送リストの写真：Gemini で読み取った行を、PDF と同じ確かめ・保存に使える（キーは返さない）', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const IMG = `data:image/jpeg;base64,${Buffer.from('fake-photo').toString('base64')}`;
  // キーが無いときは分かる文で断る
  delete process.env.GEMINI_API_KEY;
  const none = await call(ocr, { token: yamada, body: { image: IMG } });
  assert.equal(none.status, 501);
  assert.match(none.data.error, /GEMINI_API_KEY/);

  const sheetFetch = globalThis.fetch;
  const sent = [];
  const answer = { rows: [
    { run: '', checked: false, name: '見本 リハビリ', address: '東京都北区見本6-13-13', note: '7:30〜11:30\n日付の紙は入れたまま' },
    { run: '', checked: false, name: '', address: '（見出し）', note: '' },
    { run: '', checked: false, name: '見本 カフェ', address: '東京都渋谷区見本2-1', note: '11時まで' },
  ] };
  globalThis.fetch = async (target, options = {}) => {
    if (String(target).startsWith('https://generativelanguage.googleapis.com/')) {
      sent.push({ url: String(target), headers: options.headers, body: JSON.parse(options.body) });
      return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }) };
    }
    return sheetFetch(target, options);
  };
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  try {
    const got = await call(ocr, { token: yamada, body: { image: IMG } });
    assert.equal(got.status, 200);
    assert.equal(got.data.total, 2, '会社名の無い行は落とす');
    assert.deepEqual(got.data.rows.map((r) => r.name), ['見本 リハビリ', '見本 カフェ']);
    assert.equal(got.data.rows[0].note, '7:30〜11:30\n日付の紙は入れたまま');
    assert.equal(sent[0].headers['x-goog-api-key'], 'test-gemini-key');
    assert.equal(sent[0].body.generationConfig.temperature, 0);
    assert.equal(sent[0].body.contents[0].parts[1].inline_data.mime_type, 'image/jpeg');
    assert.ok(!JSON.stringify(got.data).includes('test-gemini-key'), 'キーは画面へ返さない');

    // 読み取った行で、確かめ（preview）と保存（save）
    const date = '2026-11-24';
    const pre = await call(day, { token: yamada, body: { action: 'preview', rows: got.data.rows, date, course: 'コース表' } });
    assert.equal(pre.status, 200);
    assert.equal(pre.data.total, 2);
    const saved = await call(day, { token: yamada, body: { action: 'save', rows: got.data.rows, date, course: 'コース表' } });
    assert.deepEqual(saved.data.stops.map((s) => s.name), ['見本 リハビリ', '見本 カフェ']);
    assert.equal(tab('配送').rows.length, 1 + 2);
    assert.equal((await call(day, { token: yamada, body: { action: 'save', rows: [{ name: '' }], date } })).status, 400);

    // 何も読めなければ分かる文で断る
    answer.rows = [];
    assert.equal((await call(ocr, { token: yamada, body: { image: IMG } })).status, 400);
    // 写真でないものは断る
    assert.equal((await call(ocr, { token: yamada, body: { image: 'data:text/plain;base64,AAAA' } })).status, 400);
    assert.equal((await call(ocr, { body: { image: IMG } })).status, 401);
  } finally {
    delete process.env.GEMINI_API_KEY;
    globalThis.fetch = sheetFetch;
  }
});

test('時間指定：備考・注意点から締め切りを読む（土日だけ違う指定も）。配送先に deadline を付ける', async () => {
  const d = route.deadlineOf;
  assert.equal(d('10時まで'), '10:00');
  assert.equal(d('9時30分まで'), '09:30');
  assert.equal(d('10時半まで'), '10:30');
  assert.equal(d('11時までに納品'), '11:00');
  assert.equal(d('納品時間7:30〜11:30 納品方法は別紙参照'), '11:30');
  assert.equal(d('１３：００まで'), '13:00', '全角も');
  assert.equal(d('キーボックス 14時まで（土日11時まで）', '2026-12-04'), '14:00', '金曜');
  assert.equal(d('キーボックス 14時まで（土日11時まで）', '2026-12-05'), '11:00', '土曜');
  assert.equal(d('不在時置き配'), '');
  assert.equal(d('25時まで'), '');

  loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const saved = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-24', items: LIST_A } });
  assert.deepEqual(saved.data.stops.map((s) => s.deadline), ['09:00', '08:00', '', '']);
  // 注意点に書いた時間指定も読む
  const noted = await call(day, { token: yamada, body: { action: 'note', date: '2026-11-24', name: '見本ビル 1F', text: '10時半までに納品' } });
  assert.equal(noted.data.stops[2].deadline, '10:30');
});

test('配送の API は入力を確かめる', async () => {
  loadAppsScript(USERS);
  const yamada = await signIn('1111');
  assert.equal((await call(day, { method: 'GET', url: '/api/day?date=2026-11-24' })).status, 401);
  assert.equal((await call(day, { token: yamada, method: 'GET', url: '/api/day?date=11/24' })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'preview', items: [] } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'save', date: 'x', items: LIST_A } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'add', date: '2026-11-24', stop: { name: 'x' } } })).status, 400);
  assert.equal((await call(day, { token: yamada, body: { action: 'done', date: '2026-11-24', id: 'nothere1' } })).status, 404);
  assert.equal((await call(day, { token: yamada, body: { action: 'nope' } })).status, 400);
});

test('日当：出発と終了を押すと件数と時刻が残る。自分の分だけ見え、管理者は全員分', async () => {
  loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const suzuki = await signIn('3333');
  const admin = await signIn('9999');
  const date = '2026-11-24';

  assert.equal((await call(nittou, { token: yamada, body: { kind: 'end', date } })).status, 409, '出発の前に終了は押せない');

  await call(day, { token: yamada, body: { action: 'save', date, items: LIST_A } });
  const start = await call(nittou, { token: yamada, body: { kind: 'start', date, course: 'コース表' } });
  assert.equal(start.status, 200);
  assert.match(start.data.pay.start, /^\d{2}:\d{2}$/);
  assert.equal(start.data.pay.planned, 4);

  const { data } = await call(day, { token: yamada, method: 'GET', url: `/api/day?date=${date}` });
  for (const s of data.stops.slice(0, 3)) await call(day, { token: yamada, body: { action: 'done', date, id: s.id } });
  const end = await call(nittou, { token: yamada, body: { kind: 'end', date } });
  assert.equal(end.data.pay.done, 3);
  assert.equal(end.data.pay.course, 'コース表');
  assert.match(end.data.pay.end, /^\d{2}:\d{2}$/);
  assert.equal(end.data.pay.start, start.data.pay.start, '終了を押しても出発の時刻は変わらない');
  const again = await call(nittou, { token: yamada, body: { kind: 'start', date } });
  assert.equal(again.data.pay.start, start.data.pay.start, '2便の出発を押しても、最初の出発の時刻は変わらない');

  await call(nittou, { token: suzuki, body: { kind: 'start', date: '2026-11-25' } });

  const mine = await call(nittou, { token: yamada, method: 'GET', url: '/api/nittou?month=2026-11' });
  assert.deepEqual(mine.data.pays.map((p) => p.name), ['山田']);
  assert.equal(mine.data.done, 3);
  assert.equal((await call(nittou, { token: yamada, method: 'GET', url: '/api/nittou?month=2026-11&all=1' })).status, 403);
  const all = await call(nittou, { token: admin, method: 'GET', url: '/api/nittou?month=2026-11&all=1' });
  assert.deepEqual(all.data.pays.map((p) => p.name), ['山田', '鈴木']);
  assert.equal((await call(nittou, { token: admin, method: 'GET', url: '/api/nittou?month=2026-10&all=1' })).data.pays.length, 0);
});

/** シートの汎用スクリプトを直接呼ぶ（API を通さない＝二重の守りのシート側を確かめる）。 */
function runDirect(context, code, ops) {
  return JSON.parse(context.doPost({ postData: { contents: JSON.stringify({ token: TOKEN, code, action: 'run', ops }) } }));
}

test('シート側の約束：利用者タブは読めない・書けない', () => {
  const { context } = loadAppsScript(USERS);
  assert.deepEqual(runDirect(context, '1111', [{ op: 'read', tab: '利用者' }]), { ok: false, error: 'admin' });
  assert.deepEqual(runDirect(context, '9999', [{ op: 'read', tab: '利用者' }]), { ok: false, error: 'admin' }, '管理者でも読めない');
  assert.equal(runDirect(context, '9999', [{ op: 'upsert', tab: '利用者', header: ['名前'], rows: [{ 名前: 'x' }] }]).error, 'admin');
  assert.equal(runDirect(context, '1111', [{ op: 'read', tab: 'a/b' }]).error, 'tab');
});

test('シート側の約束：「名前」の列があるタブは、管理者でなければ自分の行だけ', () => {
  const { context, tab } = loadAppsScript(USERS);
  const header = ['日当ID', '日付', '名前', '終了'];
  runDirect(context, '9999', [{ op: 'upsert', tab: '日当', header, rows: [{ 日当ID: 'a', 日付: '2026-11-24', 名前: '鈴木' }, { 日当ID: 'b', 日付: '2026-11-24', 名前: '山田' }] }]);
  // 読む：山田は自分の行だけ、管理者は全員分
  assert.deepEqual(runDirect(context, '1111', [{ op: 'read', tab: '日当' }]).results[0].rows.map((r) => r.名前), ['山田']);
  assert.equal(runDirect(context, '9999', [{ op: 'read', tab: '日当' }]).results[0].rows.length, 2);
  // 書く：他人の行は上書きできない。名前を他人にしても自分の名前になる
  assert.equal(runDirect(context, '1111', [{ op: 'upsert', tab: '日当', header, rows: [{ 日当ID: 'a', 終了: '18:00' }] }]).error, 'admin');
  runDirect(context, '1111', [{ op: 'upsert', tab: '日当', header, rows: [{ 日当ID: 'c', 日付: '2026-11-25', 名前: '鈴木' }] }]);
  assert.equal(tab('日当').rows.at(-1)[2], '山田');
  // 置き換え：他人の行は消えない
  runDirect(context, '1111', [{ op: 'replace', tab: '日当', header, where: { 日付: '2026-11-24' }, rows: [] }]);
  assert.deepEqual(tab('日当').rows.slice(1).map((r) => r[0]), ['a', 'c']);
});

test('シート側：無いタブを読んでも作らない。列が足りなければ書くときに足す', () => {
  const { context, tab } = loadAppsScript(USERS);
  assert.deepEqual(runDirect(context, '1111', [{ op: 'read', tab: '注意点' }]).results[0].rows, []);
  assert.equal(tab('注意点'), null);
  runDirect(context, '1111', [{ op: 'upsert', tab: '試し', header: ['ID', 'A'], rows: [{ ID: 'x1', A: '1' }] }]);
  runDirect(context, '1111', [{ op: 'upsert', tab: '試し', header: ['ID', 'A', 'B'], rows: [{ ID: 'x1', B: '2' }] }]);
  assert.deepEqual(tab('試し').rows, [['ID', 'A', 'B'], ['x1', '1', '2']]);
  assert.equal(runDirect(context, '1111', [{ op: 'upsert', tab: '試し', header: ['ID'], rows: [{ ID: 'y' }, { ID: 'y' }] }]).error, 'id');
});

test('通行証なし・改ざん・停止後は通らない', async () => {
  const { tab } = loadAppsScript(USERS);
  assert.equal((await call(nittou, { method: 'GET', url: '/api/nittou' })).status, 401);
  const token = await signIn('1111');
  assert.equal((await call(nittou, { token: `${token}x`, method: 'GET', url: '/api/nittou' })).status, 401);
  tab('利用者').rows[1][2] = '停止';
  assert.equal((await call(nittou, { token, method: 'GET', url: '/api/nittou' })).status, 401);
});

test('ログインは端末に残る：Cookie からも戻せて、開くたびに期限が延びる', async () => {
  const { tab } = loadAppsScript(USERS);
  const login1 = await call(login, { body: { code: '1111' } });
  const cookie = login1.headers['set-cookie'];
  assert.match(cookie, /^enishi_session=[^;]+; Max-Age=7776000; Path=\/api\/login; HttpOnly; Secure; SameSite=Strict$/);
  const jar = cookie.split(';')[0];

  // 端末の保存が消えても（Bearer なし）、Cookie から戻せる
  const back = await call(login, { cookie: jar, body: { action: 'resume' } });
  assert.equal(back.status, 200);
  assert.equal(back.data.user, '山田');
  assert.ok(back.data.token);
  assert.match(back.headers['set-cookie'], /^enishi_session=/, '戻したときも Cookie を新しくする（期限が延びる）');
  // 戻した通行証で、ふつうに使える
  assert.equal((await call(nittou, { token: back.data.token, method: 'GET', url: '/api/nittou' })).status, 200);

  // Bearer だけでも延ばせる
  assert.equal((await call(login, { token: login1.data.token, body: { action: 'resume' } })).data.user, '山田');

  // 通行証が無い・壊れているときは token: null（エラーにしない）
  assert.deepEqual((await call(login, { body: { action: 'resume' } })).data, { token: null });
  assert.deepEqual((await call(login, { cookie: 'enishi_session=broken', body: { action: 'resume' } })).data, { token: null });

  // コードを停止にしたら戻せず、Cookie も消す
  tab('利用者').rows[1][2] = '停止';
  const stopped = await call(login, { cookie: jar, body: { action: 'resume' } });
  assert.deepEqual(stopped.data, { token: null });
  assert.match(stopped.headers['set-cookie'], /Max-Age=0/);

  // ログアウトで Cookie を消す
  assert.match((await call(login, { body: { action: 'logout' } })).headers['set-cookie'], /^enishi_session=; Max-Age=0/);
});

test('ログインを戻すとき、シートに届かなければ 502（画面はログインを消さない）', async () => {
  const { context } = loadAppsScript(USERS);
  const token = (await call(login, { body: { code: '1111' } })).data.token;
  context.doPost = () => { throw new Error('down'); };
  const res = await call(login, { token, body: { action: 'resume' } });
  assert.equal(res.status, 502);
});

test('通行証は期限が切れると使えない', () => {
  const token = issueSession({ name: '山田', code: '1111' }, 0);
  assert.equal(verifySession(token, 1000)?.name, '山田');
  assert.equal(verifySession(token, 91 * 86_400_000), null);
});

test('合言葉はスクリプト プロパティから読む。無ければ何も通さない', async () => {
  const { context } = loadAppsScript(USERS, { token: null });
  const res = JSON.parse(context.doPost({ postData: { contents: JSON.stringify({ token: '', code: '1111', action: 'login' }) } }));
  assert.deepEqual(res, { ok: false, error: 'token' });
  assert.equal(JSON.parse(context.doGet()).ready, false);
  const gs = fs.readFileSync(new URL('../apps-script/endpoint.gs', import.meta.url), 'utf8');
  assert.doesNotMatch(gs, /const TOKEN\s*=/, 'コードに合言葉を書く場所を作らない');
});

test('スクリプトの版と画面側の最新版がそろっている', async () => {
  loadAppsScript(USERS);
  const gs = fs.readFileSync(new URL('../apps-script/endpoint.gs', import.meta.url), 'utf8');
  assert.equal(Number(gs.match(/const SCRIPT_VERSION = (\d+);/)[1]), SCRIPT_VERSION);
  const { data } = await call(health, { method: 'GET' });
  assert.equal(data.scriptVersion, SCRIPT_VERSION);
  assert.equal(data.scriptReady, true);
});

test('Workers の入口：/api/ は API へ、それ以外は静的ファイルへ', async () => {
  loadAppsScript(USERS);
  const { default: worker } = await import('../worker.js');
  const env = { APPS_SCRIPT_URL: process.env.APPS_SCRIPT_URL, APPS_SCRIPT_TOKEN: TOKEN, ASSETS: { fetch: async () => new Response('<html>画面</html>') } };
  const health = await worker.fetch(new Request('https://x.example/api/health'), env, {});
  assert.equal((await health.json()).scriptVersion, SCRIPT_VERSION);
  const res = await worker.fetch(new Request('https://x.example/api/login', { method: 'POST', body: JSON.stringify({ code: '1111' }) }), env, {});
  assert.equal((await res.json()).user, '山田');
  assert.equal((await worker.fetch(new Request('https://x.example/api/nope'), env, {})).status, 404);
  assert.equal(await (await worker.fetch(new Request('https://x.example/'), env, {})).text(), '<html>画面</html>');
});

test('備考の無い店には、過去に取り込んだときの備考を入れる（今回の備考があればそちら）', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const first = [
    { name: '見本カフェ', address: '東京都見本1-1', note: 'キーボックス 見本\n10時まで' },
    { name: '見本パン', address: '東京都見本2-2', note: '裏口' },
    { name: '見本食堂', address: '東京都見本3-3', note: '' },
  ];
  await call(day, { token: yamada, body: { action: 'save', date: '2026-11-24', course: 'コース表', rows: first } });
  // 次の取り込みは備考欄の無いリスト。見本パンだけは今回の備考がある
  const next = [
    { name: '見本カフェ', address: '東京都見本1-1' },
    { name: '見本 パン', address: '東京都見本2-2', note: '表から' },
    { name: '見本食堂', address: '東京都見本3-3' },
    { name: '新しい店', address: '東京都見本4-4' },
  ];
  const pre = await call(day, { token: yamada, body: { action: 'preview', date: '2026-11-25', course: '水曜コース', rows: next } });
  assert.equal(pre.data.pastNotes, 1);
  assert.equal(pre.data.stops[0].note, 'キーボックス 見本\n10時まで');
  assert.equal(pre.data.stops[0].notePast, true);
  const saved = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-25', course: '水曜コース', rows: next } });
  assert.equal(saved.data.pastNotes, 1);
  assert.deepEqual(saved.data.stops.map((s) => s.note), ['キーボックス 見本\n10時まで', '表から', '', '']);
  assert.equal(saved.data.stops[0].lock, true, '入れた備考からも鍵の店とわかる');
  const head = tab('配送').rows[0];
  assert.ok(!head.includes('notePast'), 'シートには余計な列を足さない');
  // 「注意点」タブに標準の備考が残る（今回の備考があった店は新しくなる）。注意点は空のまま
  const std = () => { const [h, ...rows] = tab('注意点').rows; return Object.fromEntries(rows.map((r) => [r[h.indexOf('会社名')], r[h.indexOf('標準の備考')]])); };
  assert.deepEqual(std(), { 見本カフェ: 'キーボックス 見本\n10時まで', 見本パン: '表から' });
  assert.equal(saved.data.stops[0].caution, '');
  // 注意点を書いても標準の備考は消えない。標準の備考を更新しても注意点は消えない
  await call(day, { token: yamada, body: { action: 'note', date: '2026-11-25', name: '見本カフェ', text: '犬に注意' } });
  // 時間だけの備考：時間は今回のもの、ほかは標準から。標準の鍵の情報は消えない
  const timeOnly = await call(day, { token: yamada, body: { action: 'save', date: '2026-11-26', course: 'コース表', rows: [{ name: '見本カフェ', address: '東京都見本1-1', note: '14時まで' }] } });
  assert.equal(timeOnly.data.stops[0].note, '14時まで\nキーボックス 見本');
  assert.equal(timeOnly.data.stops[0].deadline, '14:00');
  assert.equal(timeOnly.data.stops[0].caution, '犬に注意');
  assert.equal(std()['見本カフェ'], '14時まで\nキーボックス 見本');
  // 急な追加で備考を書かなければ、標準の備考が入る
  const added = await call(day, { token: yamada, body: { action: 'add', date: '2026-11-26', course: 'コース表', stop: { name: '見本パン', address: '東京都見本2-2' } } });
  assert.equal(added.data.stops.find((s) => s.name === '見本パン').note, '表から');
  // シートで標準の備考を直せば、次からそれを使う（データベースのときは「シートから取り込み直す」のあと）
  const sheet = tab('注意点').rows;
  sheet.find((r) => r[1] === '見本カフェ')[sheet[0].indexOf('標準の備考')] = '宅配ボックスへ';
  const pre2 = await call(day, { token: yamada, body: { action: 'preview', date: '2026-11-27', course: 'コース表', rows: [{ name: '見本カフェ', address: '東京都見本1-1' }] } });
  if (process.env.ENISHI_STORE !== 'db') assert.equal(pre2.data.stops[0].note, '宅配ボックスへ');
});

test('標準の備考の決まり：時間だけなら標準から足す、それ以外は新しいほうをそのまま使う', () => {
  const { combineNote, standardNotes } = dayDomain;
  const std = '14時まで 店内納品 キーボックス 見本';
  assert.equal(combineNote(std, ''), std);
  assert.equal(combineNote(std, '14時まで'), std, '時間も同じなら標準のまま');
  assert.equal(combineNote(std, '１１時半まで'), '１１時半まで\n店内納品 キーボックス 見本');
  assert.equal(combineNote(std, '納品時間7:30〜11:30'), '納品時間7:30〜11:30\n店内納品 キーボックス 見本');
  assert.equal(combineNote(std, '11時目安'), '11時目安\n店内納品 キーボックス 見本');
  // 中身のある備考は、古い鍵の番号などを混ぜずに置き換える
  assert.equal(combineNote(std, 'ポスト番号 右にA2回 14時まで'), 'ポスト番号 右にA2回 14時まで');
  assert.equal(combineNote('10時まで', '11時まで'), '11時まで');
  assert.equal(combineNote('14時まで（土日11時まで） 裏口へ', '10時まで'), '10時まで\n裏口へ');
  const past = [
    { id: 's3', name: 'A', date: '2026-11-22', note: '14時まで' }, { id: 's1', name: 'A', date: '2026-11-01', note: '11時まで 裏口' },
    { id: 's4', name: 'A', date: '2026-11-23', note: '' }, { id: 'f20261130x_1', name: 'A', date: '2026-11-30', note: '古い写し' }, { id: 's5', name: 'B', date: '2026-11-01', note: '過去' },
  ];
  const got = standardNotes(past, [{ key: 'b', standard: 'シートで直した' }], route.placeKey);
  assert.deepEqual([...got], [['a', '14時まで\n裏口'], ['b', 'シートで直した']]);
});

test('後から届いた完了（送り待ち）は、押した時刻で記録する（今日の3時間前まで）', async () => {
  loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const { date, time } = route.jstNow();
  const rows = [{ name: '見本A', address: '東京都見本1' }, { name: '見本B', address: '東京都見本2' }, { name: '見本C', address: '東京都見本3' }];
  const saved = await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', rows } });
  const [a, b, c] = saved.data.stops.map((s) => s.id);
  const min = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
  const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const now = min(time);
  if (now >= 10) {
    const r1 = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [a], at: hm(now - 10) } });
    assert.equal(r1.data.stops.find((s) => s.id === a).doneAt, hm(now - 10));
  }
  // 未来・古すぎる・形が違う時刻は使わない（今の時刻）
  const r2 = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [b], at: '99:99' } });
  assert.ok([time, hm(now + 1)].includes(r2.data.stops.find((s) => s.id === b).doneAt));
  if (now >= 200) {
    const r3 = await call(day, { token: yamada, body: { action: 'doneMany', date, ids: [c], at: hm(now - 200) } });
    assert.notEqual(r3.data.stops.find((s) => s.id === c).doneAt, hm(now - 200));
  }
});

test('完了などはシートを1回だけ呼ぶ（コードの確かめは読み書きの中で）。止めたコードは通らない・管理者の確かめはシートで', sheetOnly, async () => {
  const { tab } = loadAppsScript(USERS);
  const token = await signIn('1111');
  const date = '2026-11-24';
  const added = await call(day, { token, body: { action: 'add', date, stop: { name: '見本商店', address: '東京都見本区1-1' } } });
  assert.equal(added.status, 200);
  assert.equal((await call(day, { token, body: { action: 'add', date, stop: { name: '見本食堂', address: '東京都見本区2-2' } } })).status, 200);
  const id = added.data.stops[0].id;
  // シートの呼び出しを数える
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (...args) => { calls += 1; return real(...args); };
  try {
    const done = await call(day, { token, body: { action: 'doneMany', date, ids: [id], done: true } });
    assert.equal(done.status, 200);
    assert.equal(calls, 1, '完了1回でシートの呼び出しは1回');
    calls = 0;
    assert.equal((await call(day, { token, method: 'GET', url: `/api/day?date=${date}` })).status, 200);
    assert.equal(calls, 1, '開くときも1回');
  } finally {
    globalThis.fetch = real;
  }
  // 管理者でない人は、全員分の日当を見られない（シートに聞いて確かめる）
  assert.equal((await call(nittou, { token, method: 'GET', url: '/api/nittou?all=1' })).status, 403);
  const admin = await signIn('9999');
  assert.equal((await call(nittou, { token: admin, method: 'GET', url: '/api/nittou?all=1' })).status, 200);
  // コードを止めたら、通行証が正しくても完了・写真・日当は通らない
  tab('利用者').rows[1][2] = '停止';
  assert.equal((await call(day, { token, body: { action: 'doneMany', date, ids: [id], done: true } })).status, 401);
  assert.equal((await call(day, { token, method: 'GET', url: `/api/day?date=${date}` })).status, 401);
  assert.equal((await call(photo, { token, method: 'GET', url: '/api/photo?id=abcdefghijk' })).status, 401);
  assert.equal((await call(nittou, { token, body: { kind: 'start', date } })).status, 401);
});

test('1便・2便が別々のリスト：便を選んで取り込むと、その便だけ置き換わり、ほかの便と完了は残る。ルート一括は便ごと', async () => {
  const { tab } = loadAppsScript(USERS);
  const token = await signIn('1111');
  const date = '2026-12-14';
  const course = 'コース表';
  const save = (items, run) => call(day, { token, body: { action: 'save', date, course, run, items } });
  const one = await save(LIST_A, '1便');
  assert.equal(one.status, 200);
  assert.equal(one.data.run, '1便');
  assert.ok(one.data.stops.every((s) => s.run === '1便'));
  const n1 = one.data.stops.length;
  // 2便を後から取り込んでも、1便は消えない。1便→2便の順に並ぶ
  const two = await save(LIST_B, '2便');
  assert.equal(two.status, 200);
  assert.equal(two.data.stops.length, n1 + 4);
  assert.deepEqual([...new Set(two.data.stops.map((s) => s.run))], ['1便', '2便']);
  assert.deepEqual(two.data.stops.map((s) => s.no), two.data.stops.map((_, i) => i + 1));
  // 1便の1件目を完了にしてから、1便を取り込み直しても、2便と完了はそのまま
  const first = two.data.stops[0];
  await call(day, { token, body: { action: 'doneMany', date, ids: [first.id] } });
  const again = await save(LIST_A, '1便');
  assert.equal(again.data.stops.length, n1 + 4);
  assert.ok(again.data.stops.find((s) => s.name === first.name && s.run === '1便').doneAt, '完了は残る');
  assert.equal(again.data.stops.filter((s) => s.run === '2便').length, 4);
  assert.equal(tab('配送').rows.length, 1 + n1 + 4, '行が増えない');
  // 取り込む前の確かめも、その便の分だけを比べる
  const pre = await call(day, { token, body: { action: 'preview', date, course, run: '2便', items: LIST_B } });
  assert.equal(pre.data.current.count, 4);
  // ルート一括：便ごとに、まだ完了していない店（番号つき）
  const groups = again.data.runRoutes;
  assert.deepEqual(groups.map((g) => g.run), ['1便', '2便']);
  assert.equal(groups[0].count, n1 - 1, '完了した店は外す');
  assert.equal(groups[0].links[0].fromNo, 2);
  assert.equal(groups[1].links[0].fromNo, n1 + 1);
  assert.match(groups[1].links[0].url, /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=/, '今いる場所から（origin なし）');
  // 便を選ばずに取り込むと、今までどおりコース全部を置き換える
  const all = await save(LIST_B, '');
  assert.equal(all.data.stops.filter((s) => !s.doneAt).length, 4);
});

test('前回の配送先は自動では入らない。ボタン（copy=1）を押したときだけ入る（同じ曜日を優先・急な追加は入れない・二重に入らない）', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const today = route.jstNow().date;
  const shift = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
  const C = 'コース表';
  const get = (date, extra = '') => call(day, { token: yamada, method: 'GET', url: `/api/day?date=${date}${extra}` });
  const course = `&course=${encodeURIComponent(C)}`;
  // 先週の同じ曜日に LIST_A（＋急な追加）、きのうに LIST_B
  const weekAgo = await call(day, { token: yamada, body: { action: 'save', date: shift(-7), course: C, items: LIST_A } });
  await call(day, { token: yamada, body: { action: 'save', date: shift(-1), course: C, items: LIST_B } });
  await call(day, { token: yamada, body: { action: 'add', date: shift(-7), course: C, stop: { id: 'add00077', name: '見本 急な店', address: '東京都見本1' } } });
  const before = tab('配送').rows.length;

  // 開くだけでは入らない。前の画面（fill=1）から開いても入らない。過去の日・コースの指定なしでは copy でも入らない
  for (const q of [[today, course], [today, `${course}&fill=1`], [today, `&fill=1&prefer=${encodeURIComponent(C)}`], [shift(-3), `${course}&copy=1`], [today, '&copy=1']]) {
    assert.deepEqual((await get(...q)).data.stops, [], q.join(' '));
  }
  assert.equal(tab('配送').rows.length, before);

  // ボタンを押すと、先週の同じ曜日のリストが順番どおりに入る。「読み込み済み」にはならない
  const got = await get(today, `${course}&copy=1`);
  assert.deepEqual(got.data.filledFrom, { date: shift(-7), count: weekAgo.data.stops.length });
  assert.deepEqual(got.data.stops.map((s) => s.name), weekAgo.data.stops.map((s) => s.name));
  assert.deepEqual(got.data.stops.map((s) => s.note), weekAgo.data.stops.map((s) => s.note));
  assert.ok(got.data.stops.every((s) => !s.doneAt && !s.added && /^f\d{8}/.test(s.id)));
  assert.deepEqual(got.data.listed, [C]);
  assert.deepEqual(got.data.imported, []);

  // もう一度押しても二重に入らず、完了も消えない
  await call(day, { token: yamada, body: { action: 'done', date: today, course: C, id: got.data.stops[0].id, done: true } });
  const again = await get(today, `${course}&copy=1`);
  assert.equal(again.data.filledFrom, undefined);
  assert.equal(again.data.stops.length, got.data.stops.length);
  assert.ok(again.data.stops[0].doneAt);

  // その日の PDF を読み込むと置き換わり、読み込み済みになる
  const saved = await call(day, { token: yamada, body: { action: 'save', date: today, course: C, items: LIST_B } });
  assert.equal(saved.data.stops.length, 4);
  assert.ok(saved.data.stops.every((s) => !/^f\d{8}/.test(s.id)));
  assert.deepEqual(saved.data.imported, [C]);

  // 完了の無い写しだけの日は、取り込みの確かめで「別のリストが入っています」と言わない
  await get(shift(1), `${course}&copy=1`);
  const pre = await call(day, { token: yamada, body: { action: 'preview', date: shift(1), course: C, items: LIST_A } });
  assert.equal(pre.data.current, null);

  // 前回が無いコースは、何も入らない
  const none = await get(shift(2), `&copy=1&course=${encodeURIComponent('水曜コース')}`);
  assert.deepEqual(none.data.stops, []);
  assert.equal(none.data.noLast, true);
});

test('保存先のつなぎ口は呼ぶたびに作る（同時に来た別のリクエストのものを使い回さない）。思いがけない失敗は英語のまま出さない', async () => {
  loadAppsScript(USERS);
  const { default: worker } = await import('../worker.js');
  const before = globalThis.__enishiStore;
  let made = 0;
  let used = 0;
  const STORE = {
    idFromName: () => 'main',
    get: () => { made += 1; return { fetch: async () => { used += 1; return new Response(JSON.stringify({ mode: 'sheet', waiting: 0, parked: 0 })); } }; },
  };
  const env = { APPS_SCRIPT_URL: process.env.APPS_SCRIPT_URL, APPS_SCRIPT_TOKEN: TOKEN, STORE, ASSETS: { fetch: async () => new Response('') } };
  try {
    // 保存先を呼ばないリクエストでは、つなぎ口を作らない（作って取っておくと、次の人のリクエストがそれを使ってしまう）
    await worker.fetch(new Request('https://x.example/api/nope'), env, {});
    assert.equal(made, 0);
    await Promise.all([1, 2, 3].map(() => worker.fetch(new Request('https://x.example/api/health'), env, {})));
    assert.equal(used, 3);
    assert.equal(made, 3, '呼ぶたびに、そのリクエストの中で作る');

    // 実行環境の英語の失敗は、日本語の「一時的」に直して返す
    const yamada = await signIn('1111');
    globalThis.__enishiStore = async () => { throw new Error('Cannot perform I/O on behalf of a different request.'); };
    const res = await call(day, { token: yamada, method: 'GET', url: '/api/day?date=2026-12-01' });
    assert.equal(res.status, 503);
    assert.equal(res.data.code, 'temporary');
    assert.doesNotMatch(res.data.error, /[A-Za-z]{4,}/);
  } finally {
    globalThis.__enishiStore = before;
  }
});

test('同じ日に2台が別のコース：端末が覚えていなくても、アカウントごとに前に走ったコースが開く（相手のリストに引っぱられない）', async () => {
  loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const suzuki = await signIn('3333');
  const get = (token, date, extra = '') => call(day, { token, method: 'GET', url: `/api/day?date=${date}${extra}` });
  // 先週の火曜：山田はコース表、鈴木は水曜コースで出発した
  await call(day, { token: yamada, body: { action: 'save', date: '2026-11-17', course: 'コース表', items: LIST_A } });
  await call(day, { token: suzuki, body: { action: 'save', date: '2026-11-17', course: '水曜コース', items: LIST_B } });
  await call(nittou, { token: yamada, body: { kind: 'start', date: '2026-11-17', course: 'コース表' } });
  await call(nittou, { token: suzuki, body: { kind: 'start', date: '2026-11-17', course: '水曜コース' } });
  // 鈴木は日曜に別のコース（日曜コース）も走った
  await call(nittou, { token: suzuki, body: { kind: 'start', date: '2026-11-22', course: '日曜コース' } });

  // 今週の火曜：山田が先にコース表を読み込む。鈴木が新しい端末（prefer なし）で開いても、水曜コースが開く
  const date = '2026-11-24';
  await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  const s = await get(suzuki, date);
  assert.equal(s.data.course, '水曜コース', '同じ曜日に前に走ったコース（いちばん新しい日曜コースではなく）');
  assert.deepEqual(s.data.stops, []);
  assert.equal((await get(yamada, date)).data.course, 'コース表');
  // 鈴木が水曜コースを読み込んでも、山田はコース表のまま。完了の件数も混ざらない
  await call(day, { token: suzuki, body: { action: 'save', date, course: '水曜コース', items: LIST_B } });
  const y = await get(yamada, date);
  assert.equal(y.data.course, 'コース表');
  assert.equal(y.data.stops.length, 4);
  assert.equal((await get(suzuki, date)).data.stops.length, 4);
  // 端末で選んだコース（prefer）があれば、そちらが先。その日に出発を押したコースは、さらに先
  assert.equal((await get(suzuki, '2026-12-01', `&prefer=${encodeURIComponent('日曜コース')}`)).data.course, '日曜コース');
  await call(nittou, { token: suzuki, body: { kind: 'start', date: '2026-12-01', course: 'コース表' } });
  assert.equal((await get(suzuki, '2026-12-01', `&prefer=${encodeURIComponent('日曜コース')}`)).data.course, 'コース表');
  // 出発のあとで、この端末でその日にコースを選び直した（chosen=1）ときは、選んだコースが先
  assert.equal((await get(suzuki, '2026-12-01', `&prefer=${encodeURIComponent('日曜コース')}&chosen=1`)).data.course, '日曜コース');
  assert.equal((await get(suzuki, '2026-12-01', `&prefer=${encodeURIComponent('無いコース')}&chosen=1`)).data.course, 'コース表');
  // 走ったことのないアカウントは、これまでどおり（その日にリストのあるコース・曜日のコース）
  const sato = await signIn('2222').catch(() => null);
  if (sato) assert.equal((await get(sato, '2026-12-08')).data.course, 'コース表');
});

test('積み込みのチェックと納品の個数：入力なしは1個。読み込み直しても残り、次の日には持ち越さない', async () => {
  const { tab } = loadAppsScript(USERS);
  const yamada = await signIn('1111');
  const date = '2026-11-24';
  const saved = await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  const [a, b, c] = saved.data.stops;
  assert.deepEqual(saved.data.stops.map((s) => [s.count, s.loadAt]), saved.data.stops.map(() => [1, '']));

  // a は3個で積んだ、b は個数なし（＝1個）で積んだ、c は全角で「２」とだけ入れてまだ積んでいない
  const loaded = await call(day, { token: yamada, body: { action: 'load', date, course: 'コース表', items: [
    { id: a.id, loaded: true, count: 3 }, { id: b.id, loaded: true, count: '' }, { id: c.id, loaded: false, count: '２' },
  ] } });
  const by = (data, id) => data.stops.find((s) => s.id === id);
  assert.equal(by(loaded.data, a.id).count, 3);
  assert.match(by(loaded.data, a.id).loadAt, /^\d{2}:\d{2}$/);
  assert.equal(by(loaded.data, b.id).count, 1, '入力なしは1個');
  assert.match(by(loaded.data, b.id).loadAt, /^\d{2}:\d{2}$/);
  assert.equal(by(loaded.data, c.id).count, 2);
  assert.equal(by(loaded.data, c.id).loadAt, '');
  const head = tab('配送').rows[0];
  const row = tab('配送').rows.find((r) => r[0] === a.id);
  assert.equal(String(row[head.indexOf('個数')]), '3');
  assert.equal(tab('配送').rows.find((r) => r[0] === b.id)[head.indexOf('個数')], '', '1個は空のまま');

  // 個数だけ直しても、積み込んだ時刻は変わらない。チェックを外すと消える。おかしな個数は1個
  const fixed = await call(day, { token: yamada, body: { action: 'load', date, course: 'コース表', items: [
    { id: a.id, loaded: true, count: 5, loadAt: '06:15' }, { id: b.id, loaded: false, count: -4 },
  ] } });
  assert.deepEqual([by(fixed.data, a.id).count, by(fixed.data, a.id).loadAt], [5, '06:15']);
  assert.deepEqual([by(fixed.data, b.id).count, by(fixed.data, b.id).loadAt], [1, '']);

  // 完了や順番の入れ替えでは消えない
  await call(day, { token: yamada, body: { action: 'done', date, course: 'コース表', id: a.id, done: true } });
  const again = await call(day, { token: yamada, method: 'GET', url: `/api/day?date=${date}&course=${encodeURIComponent('コース表')}` });
  assert.deepEqual([by(again.data, a.id).count, by(again.data, a.id).loadAt], [5, '06:15']);

  // 同じリストを読み込み直しても、同じ店の個数と積み込みは残る
  const re = await call(day, { token: yamada, body: { action: 'save', date, course: 'コース表', items: LIST_A } });
  const sameA = re.data.stops.find((s) => s.name === a.name);
  assert.deepEqual([sameA.count, sameA.loadAt], [5, '06:15']);
  assert.equal(re.data.stops.find((s) => s.name === c.name).count, 2);

  // ほかの日の店・無い店には付かない
  const bad = await call(day, { token: yamada, body: { action: 'load', date: '2026-11-25', course: 'コース表', items: [{ id: sameA.id, loaded: true, count: 9 }] } });
  assert.equal(bad.status, 404);
  assert.equal((await call(day, { token: yamada, body: { action: 'load', date, items: [] } })).status, 400);
});

test('配送リスト：見出しが「店舗名」でも読める。備考が何行もある店の備考が、上下の店に混ざらない', async () => {
  const cell = (x, y, s) => ({ p: 1, x: x - s.length * 2, y, w: s.length * 4, s });
  const items = [cell(190, 62, '\u3000店舗名'), cell(400, 62, '住所'), cell(655, 62, '備考欄')];
  const rows = [[74, '見本A'], [86, '見本B'], [110.4, '見本C'], [134.8, '見本D'], [146.8, '見本E']];
  rows.forEach(([y, name], i) => items.push(cell(190, y, name), cell(400, y, `東京都見本区${i + 1}`)));
  // C だけ4行（表の行の高さは12、備考の行の間は8.7）。E は備考なし
  for (const [y, s] of [[74, 'A備考'], [86, 'B備考'], [97.4, 'C備考1'], [106.1, 'C備考2'], [114.8, 'C備考3'], [123.5, 'C備考4'], [134.8, 'D備考']]) items.push(cell(655, y, s));
  const got = route.parseListItems(items);
  assert.equal(got.error, undefined);
  assert.deepEqual(got.stops.map((s) => [s.name, s.note]), [['見本A', 'A備考'], ['見本B', 'B備考'], ['見本C', 'C備考1\nC備考2\nC備考3\nC備考4'], ['見本D', 'D備考'], ['見本E', '']]);
});
