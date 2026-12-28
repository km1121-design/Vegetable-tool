/**
 * 画面の自動試験（npm run test:e2e）。iPhone 13 のまねをした Chromium で、本物の画面を動かす。
 * シートは模擬（test/e2e/server.js）。LINE・pdf.js（CDN）には接続せず、ここで差し替える。
 * 日付は試験ごとに変えて、ほかの試験の配送先と混ざらないようにする。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium, devices } from 'playwright';

const PORT = '8799';
const BASE = `http://localhost:${PORT}`;
let server;
let browser;

test.before(async () => {
  server = spawn(process.execPath, [new URL('./server.js', import.meta.url).pathname], { env: { ...process.env, E2E_PORT: PORT }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => { if (String(d).includes(PORT)) resolve(); });
    server.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
  browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
});

test.after(async () => {
  await browser?.close();
  server?.kill();
});

/** 配送日を選ぶ（開き直すと今日に戻るので、そのたびに選ぶ）。 */
async function pickDate(page, date) {
  await page.fill('#date', date);
  await page.dispatchEvent('#date', 'change');
  await page.waitForTimeout(100);
  await page.waitForFunction(() => !/読み込んでいます|確かめています/.test(document.querySelector('#dayMsg')?.textContent ?? ''));
}

/** ログインして、その日（date）に配送先 names を足した画面を返す。 */
async function open(date, names = [], code = '1111') {
  const ctx = await browser.newContext({ ...devices['iPhone 13'], locale: 'ja-JP', serviceWorkers: 'block' });
  // LINE は開かずに、開こうとした URL だけ覚える
  const line = [];
  await ctx.route('https://line.me/**', (r) => { line.push(decodeURIComponent(r.request().url())); return r.fulfill({ status: 200, contentType: 'text/html', body: 'line' }); });
  const page = await ctx.newPage();
  // LINE を開いた新しい窓は閉じる
  page.on('popup', (pg) => pg.close().catch(() => {}));
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('dialog', (d) => d.accept());
  await page.goto(BASE);
  await page.fill('#code', code);
  await page.click('#loginBtn');
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, date);
  for (const name of names) {
    await page.fill('#addName', name);
    await page.fill('#addAddress', '東京都見本区1-1');
    await page.click('#addBtn');
    await page.waitForFunction((n) => [...document.querySelectorAll('.stop .name')].some((e) => e.textContent === n), name);
  }
  return { ctx, page, line, errors };
}

const doneRows = (page) => page.locator('.stop .fold').allTextContents();
const doneButtons = (page) => page.getByText('完了 → LINE', { exact: true });
/** 完了の送信（doneMany）を、ms ミリ秒遅らせる・止める（ms が null なら返事をしない）。 */
async function holdDone(page, ms) {
  await page.route('**/api/day', async (r) => {
    if (!(r.request().postData() || '').includes('doneMany')) return r.continue();
    if (ms === null) return; // 返事をしない（iPhone で LINE に切り替えたときに送信が止まるまね）
    await new Promise((x) => setTimeout(x, ms));
    return r.continue();
  });
}

test('アプリを開いた時点では PDF の部品を読み込まない。PDF を選ぶと読み込んで取り込める', async () => {
  const { ctx, page, errors } = await open('2030-01-07');
  const pdfRequests = [];
  // pdf.js の代わり：見本の配送リスト（2件）の文字を返す
  await ctx.route('https://cdn.jsdelivr.net/**', (r) => {
    pdfRequests.push(r.request().url());
    const cell = (center, y, s) => ({ str: s, width: s.length * 4.5, transform: [1, 0, 0, 1, center - (s.length * 4.5) / 2, 800 - y] });
    const items = [cell(188, 62, '会社名'), cell(304, 62, '住所'), cell(472, 62, '備考'),
      cell(188, 80, '見本食堂'), cell(304, 80, '東京都見本区1-2-3'), cell(472, 80, '10時まで'),
      cell(188, 100, '見本商店'), cell(304, 100, '東京都見本区4-5-6')];
    const body = `window.pdfjsLib = { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve({ numPages: 1,
      getPage: async () => ({ getViewport: () => ({ height: 800 }), getTextContent: async () => ({ items: ${JSON.stringify(items)} }) }) }) }) };`;
    return r.fulfill({ status: 200, contentType: 'text/javascript', body });
  });
  assert.equal(await page.evaluate(() => Boolean(window.pdfjsLib)), false, '開いただけでは読み込まない');
  assert.equal(pdfRequests.length, 0);
  await page.setInputFiles('#pdf', { name: 'list.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 見本') });
  await page.waitForSelector('#preview:not([hidden])');
  assert.equal(pdfRequests.length, 1, 'PDF を選んだときに1回だけ読み込む');
  assert.match(await page.textContent('#preview'), /見本食堂[\s\S]*見本商店/);
  await page.click('#saveList');
  await page.waitForFunction(() => document.querySelectorAll('.stop').length === 2);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('完了を押すと、返事を待たずにすぐ「完了（送信中）」になり、件数も増える。LINE には店名と件数が入る', async () => {
  const { ctx, page, line, errors } = await open('2030-01-08', ['甲', '乙', '丙']);
  await holdDone(page, 2000);
  await doneButtons(page).first().click();
  await page.waitForTimeout(200);
  const rows = await doneRows(page);
  assert.equal(rows.length, 1);
  assert.match(rows[0], /^✓ 完了 \d{2}:\d{2}（送信中）/);
  assert.match(await page.textContent('#progress'), /完了 1 \/ 3 件/);
  // 返事が来る前に2件目も押せる
  await doneButtons(page).first().click();
  await page.waitForTimeout(200);
  assert.equal((await doneRows(page)).filter((t) => t.includes('送信中')).length, 2);
  // 返事が来ると（送信中）が消える
  await page.waitForFunction(() => !document.body.innerText.includes('送信中'), null, { timeout: 15000 });
  assert.equal((await doneRows(page)).length, 2);
  assert.ok(line.some((u) => u.includes('甲　1/3　1個')), `LINE の文: ${line.join(' | ')}`);
  assert.ok(line.some((u) => u.includes('乙　2/3　1個')));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('シートが断ったときは、完了の表示を元に戻して知らせる', async () => {
  const { ctx, page, errors } = await open('2030-01-09', ['甲']);
  await page.route('**/api/day', (r) => ((r.request().postData() || '').includes('doneMany')
    ? r.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: '見本の失敗' }) })
    : r.continue()));
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelector('#dayMsg')?.textContent.includes('見本の失敗'));
  assert.equal((await doneRows(page)).length, 0);
  assert.equal(await doneButtons(page).count(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('電波が無いときは送り待ちに残り、開き直すと押した時刻のまま送る', async () => {
  const { ctx, page, errors } = await open('2030-01-10', ['甲', '乙']);
  await page.route('**/api/day', (r) => ((r.request().postData() || '').includes('doneMany') ? r.abort('internetdisconnected') : r.continue()));
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelector('#dayMsg')?.textContent.includes('電波が弱く'));
  assert.ok(await page.evaluate(() => localStorage.getItem('enishi-outbox')), '端末に送り待ちが残る');
  await page.unroute('**/api/day');
  await page.reload();
  // 開き直すと、送り待ちを自動で送る
  await page.waitForFunction(() => localStorage.getItem('enishi-outbox') === null, null, { timeout: 15000 });
  await pickDate(page, '2030-01-10');
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1 && !document.body.innerText.includes('送信中'));
  assert.equal(await doneButtons(page).count(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('送信が返事のないまま止まっても、アプリに戻れば送り直して完了になる', async () => {
  const { ctx, page, errors } = await open('2030-01-11', ['甲', '乙', '丙']);
  await holdDone(page, null);
  await doneButtons(page).first().click();
  await page.waitForTimeout(200);
  await doneButtons(page).first().click();
  await page.waitForTimeout(500);
  assert.equal((await doneRows(page)).filter((t) => t.includes('送信中')).length, 2);
  await page.unroute('**/api/day');
  // LINE に切り替えて（裏に回って）戻ったまね
  const flip = (state) => page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await flip('hidden');
  await page.waitForTimeout(100);
  await flip('visible');
  await page.waitForFunction(() => !document.body.innerText.includes('送信中'), null, { timeout: 10000 });
  assert.equal((await doneRows(page)).length, 2);
  assert.equal(await doneButtons(page).count(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('注意点は保存を待たずに出て、シートにも残る（開き直しても出る）', async () => {
  const { ctx, page, errors } = await open('2030-01-12', ['甲']);
  await page.route('**/api/day', async (r) => {
    if ((r.request().postData() || '').includes('"note"')) await new Promise((x) => setTimeout(x, 1500));
    return r.continue();
  });
  await page.getByText('注意点を書く').first().click();
  await page.fill('#editor textarea', '裏口から入る');
  await page.click('#editorSave');
  await page.waitForTimeout(200);
  assert.equal(await page.isVisible('#editor'), false, '枠はすぐ閉じる');
  assert.match(await page.textContent('.stop .caution'), /裏口から入る/);
  await page.waitForFunction(() => document.querySelector('#dayMsg')?.textContent.includes('保存しました'), null, { timeout: 10000 });
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, '2030-01-12');
  await page.waitForFunction(() => document.querySelector('.stop .caution')?.textContent.includes('裏口から入る'));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('1便・2便を別々の PDF で取り込める。ルート一括は便ごとに出る', async () => {
  const { ctx, page, errors } = await open('2030-01-14');
  let rows = [];
  await ctx.route('https://cdn.jsdelivr.net/**', (r) => {
    const cell = (center, y, s) => ({ str: s, width: s.length * 4.5, transform: [1, 0, 0, 1, center - (s.length * 4.5) / 2, 800 - y] });
    const items = [cell(188, 62, '会社名'), cell(304, 62, '住所'), cell(472, 62, '備考'),
      ...rows.flatMap(([name, addr], i) => [cell(188, 80 + i * 20, name), cell(304, 80 + i * 20, addr)])];
    const body = `window.pdfjsLib = { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve({ numPages: 1,
      getPage: async () => ({ getViewport: () => ({ height: 800 }), getTextContent: async () => ({ items: window.__items }) }) }) }) };`;
    return r.fulfill({ status: 200, contentType: 'text/javascript', body: `window.__items = ${JSON.stringify(items)};${body}` });
  });
  const importAs = async (run, list) => {
    rows = list;
    // 2回目は部品を読み直さないので、見本の文字だけ差し替える
    const cell = (center, y, s) => ({ str: s, width: s.length * 4.5, transform: [1, 0, 0, 1, center - (s.length * 4.5) / 2, 800 - y] });
    await page.evaluate((items) => { window.__items = items; }, [cell(188, 62, '会社名'), cell(304, 62, '住所'), cell(472, 62, '備考'),
      ...list.flatMap(([name, addr], i) => [cell(188, 80 + i * 20, name), cell(304, 80 + i * 20, addr)])]);
    await page.selectOption('#importRun', run);
    await page.setInputFiles('#pdf', { name: `${run}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 見本') });
    await page.waitForSelector('#preview:not([hidden])');
    assert.match(await page.textContent('#saveList'), new RegExp(`の${run}）`));
    await page.click('#saveList');
    await page.waitForFunction(() => document.querySelector('#pdfMsg')?.textContent.includes('として保存しました'));
  };
  await importAs('1便', [['一の店', '東京都見本区1-1'], ['二の店', '東京都見本区1-2']]);
  await importAs('2便', [['三の店', '東京都見本区2-1'], ['四の店', '東京都見本区2-2']]);
  const names = await page.locator('.stop .name').allTextContents();
  assert.deepEqual(names, ['一の店', '二の店', '三の店', '四の店'], '2便を取り込んでも1便は残る');
  const routes = await page.locator('#routes a').allTextContents();
  assert.deepEqual(routes, ['🗺 1便の残り 1〜2番（2件）', '🗺 2便の残り 3〜4番（2件）']);
  assert.match(await page.getAttribute('#routes a >> nth=0', 'href'), /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('ホーム画面のアプリでは、LINE の窓は1つだけ開き、アプリに戻ったら閉じる（「LINEアプリを開いて続行」が残らないように）', async () => {
  const { ctx, page, line, errors } = await open('2030-01-13', ['甲', '乙']);
  // ホーム画面から開いたまね
  await page.evaluate(() => Object.defineProperty(navigator, 'standalone', { value: true, configurable: true }));
  page.removeAllListeners('popup');
  const popups = [];
  page.on('popup', (pg) => popups.push(pg));
  await doneButtons(page).first().click();
  await page.waitForTimeout(300);
  assert.equal(popups.length, 1);
  assert.equal(line.length, 1);
  assert.ok(line[0].includes('甲'));
  const flip = (state) => page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  // 開いた直後に戻ったまねでは閉じない
  await flip('hidden');
  await flip('visible');
  await page.waitForTimeout(200);
  assert.equal(popups[0].isClosed(), false);
  // LINE で転送してから戻ったまね
  await page.waitForTimeout(1500);
  await flip('hidden');
  await flip('visible');
  await popups[0].waitForEvent('close', { timeout: 3000 }).catch(() => {});
  assert.equal(popups[0].isClosed(), true);
  await page.waitForFunction(() => !document.body.innerText.includes('送信中'));
  assert.equal((await doneRows(page)).length, 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('「LINE の開き方」で共有メニューを選ぶと、共有メニューで LINE に渡す（LINE のページは開かない）。戻すと LINE をすぐ開く', async () => {
  const { ctx, page, line, errors } = await open('2030-01-21', []);
  // 共有メニューのある端末のまね（開き直してから配送先を足す）
  await page.addInitScript(() => { window.__shared = []; navigator.share = (d) => { window.__shared.push(d.text); return Promise.resolve(); }; });
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, '2030-01-21');
  for (const name of ['甲', '乙']) {
    await page.fill('#addName', name);
    await page.fill('#addAddress', '東京都見本区1-1');
    await page.click('#addBtn');
    await page.waitForFunction((n) => [...document.querySelectorAll('.stop .name')].some((e) => e.textContent === n), name);
  }
  const popups = [];
  page.removeAllListeners('popup');
  page.on('popup', (pg) => popups.push(pg));
  assert.equal(await page.locator('#lineModeRow').isVisible(), true);
  // ふつうは LINE をすぐ開く。「共有メニューから送る」を選んだスマホだけ共有メニュー
  assert.equal(await page.inputValue('#lineMode'), 'link');
  await page.selectOption('#lineMode', 'share');
  await doneButtons(page).first().click();
  await page.waitForFunction(() => window.__shared.length === 1);
  assert.equal(await page.evaluate(() => window.__shared[0]), '甲　1/2　1個');
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1 && !document.body.innerText.includes('送信中'));
  assert.equal(popups.length, 0);
  assert.equal(line.length, 0);
  // 前の開き方に戻すと、LINE のページを開く
  await page.selectOption('#lineMode', 'link');
  await doneButtons(page).first().click();
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => window.__shared.length), 1);
  assert.equal(line.length, 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('送信中のままでも完了を取り消せる（返事が来ないだけでシートに届いていた完了も戻る）。開き直しても未完のまま', async () => {
  const { ctx, page, errors } = await open('2030-01-22', ['甲', '乙']);
  // シートには届くが、返事が画面に戻ってこないまね
  let sent = 0;
  await page.route('**/api/day', async (r) => {
    if (!(r.request().postData() || '').includes('doneMany')) return r.continue();
    sent += 1;
    if (sent > 1) return r.continue();
    await r.fetch().catch(() => {}); // 1回目：シートには届くが、返事は返さない
  });
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.body.innerText.includes('送信中'));
  await page.waitForTimeout(1200);
  // たたまれた行をひらいて、取り消す
  await page.locator('.stop .fold').first().click();
  const cancel = page.getByText('送信中…（取り消す）', { exact: true });
  await cancel.waitFor();
  assert.equal(await cancel.isEnabled(), true);
  await cancel.click();
  await page.waitForFunction(() => !document.body.innerText.includes('送信中') && document.querySelectorAll('.stop .fold').length === 0, null, { timeout: 10000 });
  assert.equal(await doneButtons(page).count(), 2);
  assert.match(await page.locator('#dayMsg').textContent(), /完了を取り消しました/);
  // 開き直しても未完のまま（送り待ちにも残っていない）
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, '2030-01-22');
  await page.waitForTimeout(800);
  assert.equal(await doneButtons(page).count(), 2);
  assert.equal(await page.evaluate(() => localStorage.getItem('enishi-outbox')), null);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('シートが一時的に失敗しても（502）、完了は捨てずに自動で送り直す。押し直さなくてよい', async () => {
  const { ctx, page, errors } = await open('2030-01-24', ['見本A', '見本B']);
  let failed = 0;
  await page.route('**/api/day', async (r) => {
    if (!(r.request().postData() || '').includes('doneMany') || failed >= 1) return r.continue();
    failed += 1;
    return r.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ code: 'script_unavailable', error: 'シートに届きませんでした。' }) });
  });
  await doneButtons(page).first().click();
  // 失敗しても「完了（送信中）」のまま。少し待つと自動で送り直して、完了になる
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1 && !document.body.innerText.includes('送信中'), null, { timeout: 15000 });
  assert.equal(failed, 1);
  assert.equal(await doneButtons(page).count(), 1, '未完に戻っていない');
  assert.equal(await page.evaluate(() => localStorage.getItem('enishi-outbox')), null);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('完了の返事が途中で切れても、画面が古いまま「未完に戻る」ことはない（送り直して最新になる）', async () => {
  const { ctx, page, errors } = await open('2030-01-25', ['見本A', '見本B']);
  let cut = 0;
  await page.route('**/api/day', async (r) => {
    if (!(r.request().postData() || '').includes('doneMany') || cut >= 1) return r.continue();
    cut += 1;
    await r.fetch().catch(() => {}); // シートには届く
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{"date":"2030-01' }); // 返事は途中で切れる
  });
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1 && !document.body.innerText.includes('送信中'), null, { timeout: 15000 });
  // もう1件押しても、1件目は完了のまま
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 2 && !document.body.innerText.includes('送信中'), null, { timeout: 15000 });
  assert.equal(await doneButtons(page).count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('開き直したとき：前に見た古い画面のあと、送り待ちがあっても最新の内容に変わる（ほかで付いた完了が未完に見えない）', async () => {
  const { ctx, page, errors } = await open('2030-01-26', ['見本A', '見本B', '見本C']);
  // 見本A を完了（画面は最新）。そのあと「古い画面の控え」に戻し、見本B の完了を送り待ちに置いて、開き直す
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1 && !document.body.innerText.includes('送信中'));
  await page.evaluate(() => {
    const c = JSON.parse(localStorage.getItem('enishi-day-cache'));
    const b = c.data.stops.find((s) => s.name === '見本B');
    for (const s of c.data.stops) { s.doneAt = ''; s.doneBy = ''; }
    localStorage.setItem('enishi-day-cache', JSON.stringify(c));
    const user = JSON.parse(localStorage.getItem('enishi-user')).name;
    // 送り待ち：シートが断る（もう無い店の ID）ものを1つ。前はこれで古い画面のまま残った
    localStorage.setItem('enishi-outbox', JSON.stringify([{ k: 'old-1', user, date: c.data.date, course: c.data.course, ids: ['smissing00000001'], done: true, lockedIds: [], at: '09:00' }]));
    return b.id;
  });
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, '2030-01-26');
  // 見本A はシートでは完了：古い控えでは未完だが、最新に変わる
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1 && !document.body.innerText.includes('送信中'), null, { timeout: 15000 });
  assert.equal(await doneButtons(page).count(), 2);
  assert.equal(await page.evaluate(() => localStorage.getItem('enishi-outbox')), null);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// この試験は最後に置く（保存先を切り替えるので。終わりにシートへ戻す）
test('保存先：管理者だけに出る。データベースに切り替えても完了でき、シートに戻せる', async () => {
  const driver = await open('2030-01-23');
  assert.equal(await driver.page.locator('#storeBox').isHidden(), true, '管理者でない人には出ない');
  const denied = await driver.page.evaluate(async () => (await fetch('/api/store', { headers: { Authorization: `Bearer ${localStorage.getItem('enishi-token')}` } })).status);
  assert.equal(denied, 403, '画面に出ないだけでなく、API でも断る');
  await driver.ctx.close();

  const { ctx, page, errors } = await open('2030-01-23', ['見本A', '見本B'], '9999');
  await page.waitForFunction(() => document.querySelector('#storeNow').textContent === 'いまの保存先：シート');
  await page.click('#storeToDb');
  await page.waitForFunction(() => document.querySelector('#storeNow').textContent.includes('データベース'));
  assert.equal(await page.locator('#storeToDb').isHidden(), true);
  assert.equal(await page.locator('#storePull').isVisible(), true);
  // 読み込んだ配送先がそのまま出て、完了できる
  await page.waitForFunction(() => document.querySelectorAll('.stop .name').length === 2);
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1 && !document.body.innerText.includes('送信中'));
  const health = await page.evaluate(async () => (await fetch('/api/health')).json());
  assert.equal(health.store.mode, 'db');
  // シートに戻す（写し終えてから戻る）。完了は残っている
  await page.click('#storeToSheet');
  await page.waitForFunction(() => document.querySelector('#storeNow').textContent === 'いまの保存先：シート');
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, '2030-01-23');
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1);
  assert.equal(await doneButtons(page).count(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('完了のあと10秒だけ「取り消す」が出る。押すと確認なしで未完に戻る。10秒たつと消える', async () => {
  const { ctx, page, errors } = await open('2030-02-05', ['甲', '乙']);
  const dialogs = [];
  page.on('dialog', (d) => dialogs.push(d.message()));
  await doneButtons(page).first().click();
  await page.waitForSelector('#undoOneBar:not([hidden])');
  assert.match(await page.locator('#undoOneBar').textContent(), /「甲」を完了にしました[\s\S]*10秒以内に/);
  await page.waitForTimeout(600); // 送り終わってからの取り消しも試す
  await page.click('#undoOneBtn');
  // 取り消しの送信が終わると、2件とも「完了 → LINE」に戻る
  await page.waitForFunction(() => [...document.querySelectorAll('.stop a.btn')].filter((e) => e.textContent === '完了 → LINE').length === 2, null, { timeout: 10000 });
  assert.equal(await page.locator('#undoOneBar').isHidden(), true);
  assert.equal(await doneButtons(page).count(), 2);
  assert.deepEqual(dialogs, [], '確認を出さない');
  // もう一度完了にして、10秒待つとバーが消える（完了はそのまま）
  await doneButtons(page).first().click();
  await page.waitForSelector('#undoOneBar:not([hidden])');
  await page.waitForSelector('#undoOneBar[hidden]', { state: 'attached', timeout: 13000 });
  assert.equal(await page.locator('.stop .fold').count(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('ほかのコースが先に読み込まれている日でも、いつものコースが開く。ファイルを読み込んでもコースは変わらない。一時的な失敗は自動でやり直す', async () => {
  const date = '2030-03-12'; // 火曜（曜日のコースはコース表）
  const { ctx, page, errors } = await open(date, ['先に入った店']);
  assert.equal(await page.inputValue('#course'), 'コース表');
  const cell = (center, y, s) => ({ str: s, width: s.length * 4.5, transform: [1, 0, 0, 1, center - (s.length * 4.5) / 2, 800 - y] });
  const items = [cell(188, 62, '会社名'), cell(304, 62, '住所'), cell(472, 62, '備考'),
    cell(188, 80, '読み込んだ店A'), cell(304, 80, '東京都見本区3-1'), cell(188, 100, '読み込んだ店B'), cell(304, 100, '東京都見本区3-2')];
  await ctx.route('https://cdn.jsdelivr.net/**', (r) => r.fulfill({ status: 200, contentType: 'text/javascript',
    body: `window.pdfjsLib = { GlobalWorkerOptions: {}, getDocument: () => ({ promise: Promise.resolve({ numPages: 1,
      getPage: async () => ({ getViewport: () => ({ height: 800 }), getTextContent: async () => ({ items: ${JSON.stringify(items)} }) }) }) }) };` }));

  // 自分のコースを選ぶ（端末が覚える）
  await page.selectOption('#course', '水曜コース');
  await page.waitForFunction(() => !/読み込んでいます|確かめています/.test(document.querySelector('#dayMsg')?.textContent ?? ''));

  // 開き直す（iPhone はファイルを選ぶ画面から戻るとアプリを開き直すことがある）。コース表にリストがあっても、水曜コースが開く
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, date);
  assert.equal(await page.inputValue('#course'), '水曜コース');

  // サーバーの一時的な失敗：1回だけ自動でやり直すので、赤い知らせは出ない。コースの選び方も空にならない
  let failed = 0;
  await page.route('**/api/day?*', (r) => {
    if (failed) return r.continue();
    failed += 1;
    return r.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'temporary', error: '一時的に処理できませんでした。' }) });
  });
  await pickDate(page, '2030-03-13');
  assert.equal(failed, 1);
  assert.doesNotMatch(await page.getAttribute('#dayMsg', 'class'), /bad/);
  assert.equal(await page.inputValue('#course'), '水曜コース');
  await page.unroute('**/api/day?*');
  await pickDate(page, date);

  // ファイルを読み込む：確かめの画面も保存先も水曜コース。保存したあともコースはそのまま
  await page.setInputFiles('#pdf', { name: 'list.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 見本') });
  await page.waitForSelector('#preview:not([hidden])');
  assert.match(await page.textContent('#saveList'), /（水曜コース）/);
  await page.click('#saveList');
  await page.waitForFunction(() => document.querySelector('#pdfMsg')?.textContent.includes('保存しました'));
  assert.equal(await page.inputValue('#course'), '水曜コース');
  assert.deepEqual(await page.locator('.stop .name').allTextContents(), ['読み込んだ店A', '読み込んだ店B']);
  // 読み込めたことが、配送先の上に出る
  assert.equal(await page.textContent('#listState'), '✅ 3月12日のリスト読み込み済み（2件）');
  assert.equal(await page.textContent('#dayMsg'), '読み取った 2件が、すべて配送先に入っています。');
  // 先に入っていたコース表のリストは、そのまま
  await page.selectOption('#course', 'コース表');
  await page.waitForFunction(() => [...document.querySelectorAll('.stop .name')].some((e) => e.textContent === '先に入った店'));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('積み込みチェック：積んだ店にチェック、個数は入れなければ1個。自動で保存され、閉じると配送先に個数が出て、開き直しても残る', async () => {
  const date = '2030-04-09';
  const { ctx, page, line, errors } = await open(date, ['積む店A', '積む店B', '積む店C']);
  assert.equal(await page.textContent('#loadSum'), '積み込み 0 / 3 件・合計 3 個');
  await page.click('#loadOpen');
  await page.waitForSelector('#loader:not([hidden])');
  const rows = page.locator('.loadRow');
  assert.equal(await rows.count(), 3);
  // A：チェックして ＋ を2回（3個）。B：チェックだけ（個数は空のまま＝1個）。C：個数だけ 2、チェックなし
  await rows.nth(0).locator('input[type=checkbox]').check();
  await rows.nth(0).getByText('＋').click();
  await rows.nth(0).getByText('＋').click();
  await rows.nth(1).locator('input[type=checkbox]').check();
  assert.equal(await rows.nth(1).locator('.qty input').inputValue(), '', '個数は空のまま（1個）');
  await rows.nth(2).locator('.qty input').fill('2');
  assert.equal(await page.textContent('#loaderSum'), '積み込み 2 / 3 件・合計 6 個');
  // − は 1 より下がらない
  await rows.nth(1).getByText('−').click();
  assert.equal(await rows.nth(1).locator('.qty input').inputValue(), '1');
  // 保存のボタンは無く、自動で保存される
  await page.waitForFunction(() => document.querySelector('#loaderMsg')?.textContent.includes('自動で保存しました'));
  await page.click('#loaderClose');
  assert.equal(await page.isHidden('#loader'), true);
  assert.equal(await page.textContent('#loadSum'), '積み込み 2 / 3 件・合計 6 個');
  const tags = () => page.locator('.stop').evaluateAll((els) => els.map((e) => [...e.querySelectorAll('.tag')].map((t) => t.textContent).filter((t) => t.startsWith('📦')).join('')));
  assert.deepEqual(await tags(), ['📦 3個 ✓', '📦 1個 ✓', '📦 2個']);

  // 開き直しても残る。「全部にチェック」で残りも積んだことにできる。完了にしても個数は消えない
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, date);
  assert.deepEqual(await tags(), ['📦 3個 ✓', '📦 1個 ✓', '📦 2個']);
  await page.click('#loadOpen');
  assert.equal(await page.locator('.loadRow').nth(0).locator('.qty input').inputValue(), '3');
  await page.click('#loaderAll');
  assert.equal(await page.textContent('#loaderAll'), '全部はずす');
  await page.click('#loaderClose');
  await page.waitForFunction(() => document.querySelector('#loadSum')?.textContent === '積み込み 3 / 3 件・合計 6 個');
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.stop.done').length === 1);
  assert.equal(await page.textContent('#loadSum'), '積み込み 3 / 3 件・合計 6 個');
  // 完了の報告に、入れた個数が入る（まとめて完了も1行ずつ）
  await page.waitForTimeout(300);
  assert.ok(line.some((u) => u.includes('積む店A　1/3　3個')), `LINE の文: ${line.join(' | ')}`);
  for (const box of await page.locator('.stop:not(.done) .pick input').all()) await box.check();
  const bulk = decodeURIComponent(await page.getAttribute('#bulkDone', 'href'));
  assert.ok(bulk.includes('積む店B　2/3　1個\n積む店C　3/3　2個'), bulk);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('積み込みチェックの途中で閉じても、電波が切れても、アプリを落としても消えない。電波が戻ると自動でシートに保存する', async () => {
  const date = '2030-04-10';
  const { ctx, page, errors } = await open(date, ['消えない店A', '消えない店B']);
  // 積み込みの保存だけ、電波が無いことにする
  let online = false;
  let sent = 0;
  await page.route('**/api/day', (r) => {
    if (!(r.request().postData() || '').includes('"load"')) return r.continue();
    sent += 1;
    return online ? r.continue() : r.abort();
  });
  await page.click('#loadOpen');
  const rows = page.locator('.loadRow');
  await rows.nth(0).locator('input[type=checkbox]').check();
  await rows.nth(0).getByText('＋').click();
  await page.waitForFunction(() => document.querySelector('#loaderMsg')?.textContent.includes('このスマホには残っている'));
  // 閉じるを押さずにアプリを落とす → 開き直しても、チェックと個数は残っている
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, date);
  assert.equal(await page.textContent('#loadSum'), '積み込み 1 / 2 件・合計 3 個（保存中…）');
  assert.ok(sent >= 1);
  // 電波が戻ると自動で送る
  online = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => document.querySelector('#loadSum')?.textContent === '積み込み 1 / 2 件・合計 3 個');
  // このスマホの控えを消して開き直しても（＝シートから読んでも）残っている
  await page.evaluate(() => { localStorage.removeItem('enishi-loadbox'); localStorage.removeItem('enishi-day-cache'); });
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, date);
  assert.equal(await page.textContent('#loadSum'), '積み込み 1 / 2 件・合計 3 個');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('リストの無い日は空で始まる。前回の配送先はボタンを押したときだけ入り、読み込んでいないことが分かる', async () => {
  const shift = (n) => new Date(Date.now() + 9 * 3600e3 + n * 86400e3).toISOString().slice(0, 10);
  const { ctx, page, errors } = await open(shift(40));
  const course = '水曜コース';
  const choose = async (date) => {
    await pickDate(page, date);
    await page.selectOption('#course', course);
    await page.waitForFunction(() => !/読み込んでいます|確かめています/.test(document.querySelector('#dayMsg')?.textContent ?? ''));
  };
  await choose(shift(40));
  // 前回のリスト（読み込んだもの）を用意する
  await page.evaluate(async ([date, c]) => {
    showDay(await api('day', { method: 'POST', body: { action: 'save', date, course: c, rows: [{ name: '前回の店', address: '東京都見本区9-1', note: '' }] } }));
  }, [shift(40), course]);
  assert.match(await page.textContent('#listState'), /^✅ .*読み込み済み（1件）$/);

  await choose(shift(47));
  assert.equal(await page.locator('.stop').count(), 0, '自動では入らない');
  assert.equal(await page.isHidden('#listState'), true);
  await page.click('#copyLast');
  await page.waitForFunction(() => document.querySelectorAll('.stop').length === 1);
  assert.match(await page.textContent('#listState'), /^⚠️ 出ているのは前回の配送先です（1件）。.*まだ読み込んでいません。$/);
  assert.equal(await page.isHidden('#copyBox'), true);
  assert.doesNotMatch(await page.locator('#course option:checked').textContent(), /読み込み済み/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('完了の取り消しは、返事を待たずにすぐ未完に戻る。すぐ完了に押し直しても、最後に押したほうがシートに残る', async () => {
  const { ctx, page, errors } = await open('2030-03-05', ['甲', '乙']);
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1 && !document.body.innerText.includes('送信中'));
  await holdDone(page, 2500);
  // 取り消し：返事（2.5秒後）を待たずに戻り、件数と「次にやること」も戻る
  await page.click('#undoOneBtn');
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 0, null, { timeout: 600 });
  assert.match(await page.textContent('#progress'), /完了 0 \/ 2 件/);
  assert.match(await page.textContent('#nextCard .name'), /甲/);
  assert.match(await page.textContent('#dayMsg'), /「甲」の完了を取り消しました/);
  // 取り消しを送っている途中で、もう一度完了にして、また取り消して、完了にする
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1, null, { timeout: 600 });
  await page.click('#undoOneBtn');
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 0, null, { timeout: 600 });
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 1 && !document.body.innerText.includes('送信中'), null, { timeout: 15000 });
  assert.equal(await page.evaluate(() => localStorage.getItem('enishi-outbox')), null);
  await page.reload();
  await page.waitForSelector('#app:not([hidden])');
  await pickDate(page, '2030-03-05');
  await page.waitForFunction(() => document.querySelectorAll('.stop').length === 2);
  assert.equal((await doneRows(page)).length, 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('電波が無いときの取り消しも、すぐ未完に戻る。電波が戻ると、古い完了に打ち消されずに取り消しが残る', async () => {
  const { ctx, page, errors } = await open('2030-03-06', ['甲']);
  await ctx.setOffline(true);
  await doneButtons(page).first().click();
  await page.waitForFunction(() => document.querySelector('#dayMsg').textContent.includes('完了をまだ送れていません'));
  await page.click('#undoOneBtn');
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 0, null, { timeout: 600 });
  await page.waitForFunction(() => document.querySelector('#nextMsg').textContent.includes('取り消しをまだ送れていません'));
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('enishi-outbox')).map((o) => o.done).join()), 'false');
  await ctx.setOffline(false);
  await page.waitForFunction(() => localStorage.getItem('enishi-outbox') === null, null, { timeout: 15000 });
  assert.equal(await doneButtons(page).count(), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('「次にやること」に次の1件だけが出る。続けて触れても次の店まで完了にならない。次でない店は、もう一度押すまで LINE を開かない', async () => {
  const { ctx, page, line, errors } = await open('2030-03-07', ['甲', '乙', '丙', '丁']);
  const btn = page.locator('#nextCard a.good');
  assert.equal(await btn.textContent(), '「甲」を完了 → LINE');
  await page.waitForTimeout(1100);
  await btn.click();
  await page.waitForFunction(() => document.querySelector('#nextCard a.good').textContent.includes('乙'));
  await btn.click(); // 続けて触れた
  await page.waitForTimeout(400);
  assert.equal((await doneRows(page)).length, 1);
  assert.equal(line.length, 1);
  // 一覧の丁（次は乙）：1回目は確かめるだけ、2回目で完了
  const row = page.locator('.stop', { has: page.locator('.name', { hasText: '丁' }) });
  await row.locator('.acts a').nth(1).click();
  assert.equal(await row.locator('.acts a').nth(1).textContent(), 'もう一度押して完了');
  assert.match(await row.locator('.askNote').textContent(), /次の店は「乙」です。「丁」で合っていれば/);
  await page.waitForTimeout(600);
  assert.equal(line.length, 1);
  await row.locator('.acts a').nth(1).click();
  await page.waitForFunction(() => document.querySelectorAll('.stop .fold').length === 2);
  assert.ok(line.some((u) => u.includes('丁　2/4　1個')), line.join(' | '));
  assert.match(await btn.textContent(), /乙/);
  for (const name of ['乙', '丙']) {
    await page.waitForFunction((n) => document.querySelector('#nextCard a.good')?.textContent.includes(n), name);
    await page.waitForTimeout(1100);
    await btn.click();
  }
  await page.waitForFunction(() => document.querySelector('#nextCard').textContent.includes('全部完了しました'));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('「次にやること」にも、注意点が省略されずに最初から出る', async () => {
  const { ctx, page, errors } = await open('2030-03-08', ['注意の店', '乙']);
  const text = ['1行目', '2行目', '3行目', '4行目', '5行目', '6行目'].join('\n');
  await page.evaluate(async (t) => { showDay(await api('day', { method: 'POST', body: { action: 'note', date: day.date, name: '注意の店', text: t } })); }, text);
  const box = page.locator('#nextCard .caution');
  assert.match(await box.innerText(), /注意点（次回も表示）[\s\S]*1行目[\s\S]*6行目/);
  assert.equal(await box.evaluate((e) => e.scrollHeight <= e.clientHeight + 1), true, '途中で切れていない');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('戻り予定の LINE は「縁様に戻ります」。画面の道案内は出発地点の名前のまま', async () => {
  const { ctx, page, errors } = await open('2030-03-09');
  await page.evaluate(async () => {
    const rows = [{ run: '1便', name: '甲', address: '東京都見本区1-1' }, { run: '2便', name: '乙', address: '東京都見本区1-2' }];
    showDay(await api('day', { method: 'POST', body: { action: 'save', date: day.date, course: day.course, rows } }));
  });
  await doneButtons(page).first().click();
  const send = page.locator('#backCard a[href^="https://line.me/"]');
  await send.waitFor();
  const text = await send.evaluate((a) => new URL(a.href).searchParams.get('text'));
  assert.match(text, /^1便終了しました。\n(\d{2}:\d{2}|--:--)頃縁様に戻ります。$/);
  assert.match(await page.textContent('#backCard'), /メゾン新高島平へ道案内/);
  assert.deepEqual(errors, []);
  await ctx.close();
});
