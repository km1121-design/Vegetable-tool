/**
 * 本物の apps-script/endpoint.gs を、模擬のスプレッドシートの上で動かす。
 * fetch を差し替えて、API（api/*.js）→ Apps Script の通しを Google なしで試せる。
 */

import fs from 'node:fs';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { StoreCore } from '../src/storage/storeCore.js';

/**
 * 保存先のデータベース（本番は Durable Object の SQLite）を、node の SQLite の上で動かす。
 * sync: true のとき、書き込みのたびにその場でシートへ写す（試験でシートの中身を確かめられるように）。
 */
export function makeStore({ sync = true, ...options } = {}) {
  const db = new DatabaseSync(':memory:');
  const scheduled = [];
  const jobs = [];
  const core = new StoreCore({
    sql: (query, ...params) => {
      const st = db.prepare(query);
      if (/^\s*(SELECT|WITH)/i.test(query)) return st.all(...params);
      st.run(...params);
      return [];
    },
    tx: (fn) => {
      db.exec('BEGIN');
      try { fn(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    schedule: (ms) => scheduled.push(ms),
    background: (promise) => jobs.push(promise),
    ...options,
  });
  const store = async (body) => {
    try {
      const data = await core.handle(body);
      if (sync) { await Promise.all(jobs.splice(0)); await core.flush(); }
      return data;
    } catch (error) {
      if (error instanceof Error) return { error: { status: 500, code: 'server', message: '保存に失敗しました。', detail: error.message } };
      return { error };
    }
  };
  return { core, store, scheduled, jobs, db };
}

/** ENISHI_STORE=db のとき、通し試験をデータベースが正の形で動かす（シートへはその場で写す）。 */
export const DB_MODE = process.env.ENISHI_STORE === 'db';

export const TOKEN = 'test-shared-secret-123';

export function makeSheet(name, initial = [], { maxRows = 1000 } = {}) {
  const rows = initial.map((row) => [...row]);
  let max = maxRows;
  const cellAt = (r, c) => rows[r - 1]?.[c - 1] ?? '';
  const put = (r, c, value) => {
    if (r > max) throw new Error(`範囲外の行 ${r}（最大 ${max}）`);
    while (rows.length < r) rows.push([]);
    rows[r - 1][c - 1] = value;
  };
  return {
    rows,
    getName: () => name,
    getLastRow: () => rows.length,
    getLastColumn: () => rows.reduce((m, r) => Math.max(m, r.length), 0),
    getMaxRows: () => max,
    insertRowsAfter: (after, count) => { max += count; },
    setMaxRows: (n) => { max = n; },
    appendRow: (row) => { if (rows.length >= max) max += 1; rows.push([...row]); },
    setFrozenRows() {},
    getRange: (r, c = 1, numRows = 1, numCols = 1) => ({
      getValues: () => Array.from({ length: numRows }, (u, i) => Array.from({ length: numCols }, (v, j) => cellAt(r + i, c + j))),
      setNumberFormat() {},
      setValues: (values) => values.forEach((row, i) => row.forEach((value, j) => put(r + i, c + j, value))),
      clearContent: () => {
        for (let i = 0; i < numRows; i += 1) for (let j = 0; j < numCols; j += 1) if (rows[r - 1 + i]) rows[r - 1 + i][c - 1 + j] = '';
        // 本物のシートと同じく、末尾の空行は getLastRow に数えない
        while (rows.length && rows.at(-1).every((v) => v === '' || v === undefined)) rows.pop();
      },
    }),
  };
}

/** users: [[名前, 利用コード, 有効, 区分], ...] */
export function loadAppsScript(users, { url = process.env.APPS_SCRIPT_URL, token = TOKEN } = {}) {
  const sheets = [makeSheet('利用者', [['名前', '利用コード', '有効', '区分', 'メモ'], ...users])];
  const book = {
    getSheetByName: (n) => sheets.find((sheet) => sheet.getName() === n) ?? null,
    insertSheet: (n) => { const sheet = makeSheet(n); sheets.push(sheet); return sheet; },
  };
  const drive = makeDrive();
  // スクリプト プロパティ（合言葉はここから読む。本物と同じ）
  const props = token == null ? {} : { TOKEN: token };
  const context = {
    console,
    // 合言葉はスクリプト プロパティから読む（本物と同じ）
    // ドライブの模擬（フォルダとファイル。files でのぞける）
    DriveApp: drive,
    Logger: { log() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (key) => (key in props ? props[key] : null), setProperty: (key, value) => { props[key] = String(value); } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Session: { getScriptTimeZone: () => 'Asia/Tokyo', getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => book },
    Utilities: {
      base64Decode: (text) => [...Buffer.from(text, 'base64')],
      base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
      newBlob: (bytes, mime, name) => ({ bytes, mime, name }),
      formatDate: (date, tz, format) => {
        const iso = new Date(date.getTime() + 9 * 3600e3).toISOString();
        return format === 'HH:mm' ? iso.slice(11, 16) : iso.slice(0, 10);
      },
    },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (text) => ({ setMimeType: () => text }) },
  };
  const source = fs.readFileSync(new URL('../apps-script/endpoint.gs', import.meta.url), 'utf8');
  vm.createContext(context);
  vm.runInContext(source, context);

  globalThis.fetch = async (target, options = {}) => {
    if (target !== url) throw new Error(`unexpected fetch: ${target}`);
    const text = options.method === 'POST' ? context.doPost({ postData: { contents: options.body } }) : context.doGet();
    return { status: 200, text: async () => text };
  };
  delete globalThis.__enishiStore;
  let db = null;
  if (DB_MODE) {
    db = makeStore({ strictUsers: true, sheetTabFreshMs: 0 });
    db.core.setMeta('mode', 'db');
    // 「コース」タブはシートが正（本番は数分おきに裏で読み直す）。試験ではシートを直した直後に読むので、毎回読み直す
    globalThis.__enishiStore = async (body) => {
      if (body.action === 'run' && body.ops.some((op) => op.tab === 'コース')) await db.core.pull(body.code, ['コース']).catch(() => {});
      return db.store(body);
    };
  }
  return { sheets, context, drive, props, db, tab: (n) => book.getSheetByName(n) };
}

/** ドライブの模擬。フォルダとファイルを持ち、getParents でフォルダを返す。 */
export function makeDrive() {
  let seq = 0;
  const folders = [];
  const files = new Map();
  const iter = (list) => { let i = 0; return { hasNext: () => i < list.length, next: () => list[i++] }; };
  const makeFolder = (name) => {
    const folder = {
      id: `folder${++seq}xxxxxx`, name, trashed: false,
      getId: () => folder.id,
      getName: () => folder.name,
      isTrashed: () => folder.trashed,
      createFile: (blob) => {
        const id = `file${++seq}xxxxxxxxxx`;
        const file = {
          id, blob, trashed: false, parent: folder,
          getId: () => id,
          getMimeType: () => blob.mime,
          getBlob: () => ({ getBytes: () => blob.bytes }),
          getParents: () => iter([folder]),
          setTrashed: (v) => { file.trashed = v; },
        };
        files.set(id, file);
        return file;
      },
    };
    folders.push(folder);
    return folder;
  };
  return {
    files,
    folders,
    getFoldersByName: (name) => iter(folders.filter((f) => f.name === name)),
    createFolder: (name) => makeFolder(name),
    getFolderById: (id) => { const f = folders.find((x) => x.id === id); if (!f) throw new Error('not found'); return f; },
    getFileById: (id) => { if (!files.has(id)) throw new Error('not found'); return files.get(id); },
    /** 写真のフォルダの外にあるファイル（読めてはいけない）を作る。 */
    outsideFile: () => makeFolder('ほかのフォルダ').createFile({ bytes: [1, 2, 3], mime: 'image/jpeg', name: 'secret' }),
  };
}

/** api/*.js を (request, response) の形で呼ぶ。 */
export async function call(handler, { body, token, cookie, url = '/', method = 'POST' } = {}) {
  const request = {
    method,
    url,
    body,
    query: Object.fromEntries(new URL(url, 'http://local').searchParams),
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(cookie ? { cookie } : {}) },
  };
  let status = 200;
  let payload;
  const headers = {};
  const response = {
    setHeader(key, value) { headers[key.toLowerCase()] = String(value); },
    status(code) { status = code; return response; },
    json(data) { payload = data; return response; },
  };
  await handler(request, response);
  return { status, data: payload, headers };
}
