/**
 * データベース（Cloudflare の Durable Object の SQLite）の上で、シートのスクリプト
 * （apps-script/endpoint.gs の runOp_）と同じ決まりで表を読み書きする。
 *
 * API 側（api/*.js）はこれまでどおり op（read / upsert / replace）を渡すだけ。保存先がシートでも
 * データベースでも同じ結果になるように、権限の約束もそのまま写してある：
 *   - 「利用者」タブは読めない・書けない
 *   - 「名前」の列があるタブ（日当など）は、管理者でない人は自分の名前の行だけ読める・書ける
 *
 * sql(query, ...params) は行（{列: 値}）の配列を返す関数（同期）。
 */

export const USER_TAB = '利用者';
/** この列があるタブは、管理者でなければ自分の行だけ。 */
export const OWNER_COL = '名前';
/** この列で絞る読み書きが多いので、索引を持つ。 */
export const DATE_COL = '日付';

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS rows (tab TEXT NOT NULL, id TEXT NOT NULL, pos INTEGER NOT NULL, d TEXT NOT NULL DEFAULT '', data TEXT NOT NULL, PRIMARY KEY (tab, id))`,
  'CREATE INDEX IF NOT EXISTS rows_d ON rows (tab, d)',
  'CREATE INDEX IF NOT EXISTS rows_pos ON rows (tab, pos)',
  'CREATE TABLE IF NOT EXISTS heads (tab TEXT PRIMARY KEY, head TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
  // シートへ写すのを待っている書き込み（順番どおりに写す）
  `CREATE TABLE IF NOT EXISTS queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, ops TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, err TEXT NOT NULL DEFAULT '', parked INTEGER NOT NULL DEFAULT 0)`,
  // 利用コードの確かめの控え（コードそのものではなく、ハッシュで持つ）
  'CREATE TABLE IF NOT EXISTS users (h TEXT PRIMARY KEY, name TEXT NOT NULL, admin INTEGER NOT NULL, at INTEGER NOT NULL)',
];

const fail = (code) => new Error(code);
const text = (value) => (value == null ? '' : String(value));
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function cleanHeader(header) {
  const list = (Array.isArray(header) ? header : []).map((h) => String(h || '').trim()).filter(Boolean);
  if (!list.length) throw fail('header');
  return list;
}

function headOf(sql, tab) {
  const [row] = sql('SELECT head FROM heads WHERE tab = ?', tab);
  return row ? JSON.parse(row.head) : null;
}

/** 見出し。足りない列は最後に足す（シートと同じ）。 */
function ensureHead(sql, tab, header) {
  const head = headOf(sql, tab);
  if (!head) {
    sql('INSERT INTO heads (tab, head) VALUES (?, ?)', tab, JSON.stringify(header));
    return [...header];
  }
  const missing = header.filter((h) => !head.includes(h));
  if (!missing.length) return head;
  const next = [...head, ...missing];
  sql('UPDATE heads SET head = ? WHERE tab = ?', JSON.stringify(next), tab);
  return next;
}

/** 保存してある行 → 見出しの列をすべて持つ {列: 文字}。 */
function rowObject(head, data) {
  const o = {};
  for (const h of head) o[h] = text(data[h]);
  return o;
}

function matches(obj, where) {
  if (!where) return true;
  return Object.keys(where).every((k) => text(obj[k]) === String(where[k]));
}

const mine = (user, head, obj) => user.admin || !head.includes(OWNER_COL) || obj[OWNER_COL] === user.name;

/** where に日付があれば、その日の行だけを索引で取り出す（無ければタブの全行）。並びは書いた順。 */
function stored(sql, tab, where) {
  const list = where && has(where, DATE_COL)
    ? sql('SELECT id, pos, data FROM rows WHERE tab = ? AND d = ? ORDER BY pos', tab, String(where[DATE_COL]))
    : sql('SELECT id, pos, data FROM rows WHERE tab = ? ORDER BY pos', tab);
  return list.map((r) => ({ id: r.id, pos: r.pos, data: JSON.parse(r.data) }));
}

const maxPos = (sql, tab) => Number(sql('SELECT COALESCE(MAX(pos), 0) AS m FROM rows WHERE tab = ?', tab)[0].m);

function readOp(sql, user, tab, where) {
  const head = headOf(sql, tab);
  if (!head) return { rows: [] };
  const rows = [];
  for (const r of stored(sql, tab, where)) {
    const o = rowObject(head, r.data);
    if (!o[head[0]]) continue;
    if (!mine(user, head, o) || !matches(o, where)) continue;
    rows.push(o);
  }
  return { rows };
}

/** 渡した列だけ書き換える（渡していない列は base のまま）。 */
function toRow(head, obj, base) {
  const o = {};
  for (const h of head) o[h] = has(obj, h) ? text(obj[h]) : (base ? base[h] : '');
  return o;
}

function upsertOp(sql, user, tab, header, rows, where, onlyExisting) {
  const head = ensureHead(sql, tab, header);
  const key = head[0];
  const owner = head.includes(OWNER_COL);
  const fresh = new Set();
  let pos = null;
  let updated = 0;
  let added = 0;
  for (const given of rows) {
    const row = { ...(given || {}) };
    const id = text(row[key]);
    if (!id) throw fail('id');
    if (owner && !user.admin) row[OWNER_COL] = user.name;
    if (fresh.has(id)) throw fail('id');
    const [found] = sql('SELECT data FROM rows WHERE tab = ? AND id = ?', tab, id);
    if (found) {
      const old = rowObject(head, JSON.parse(found.data));
      if (!mine(user, head, old)) throw fail('admin');
      if (!matches(old, where)) continue;
      const next = toRow(head, row, old);
      sql('UPDATE rows SET data = ?, d = ? WHERE tab = ? AND id = ?', JSON.stringify(next), text(next[DATE_COL]), tab, id);
      updated += 1;
    } else if (!onlyExisting) {
      const next = toRow(head, row, null);
      pos = (pos ?? maxPos(sql, tab)) + 1;
      sql('INSERT INTO rows (tab, id, pos, d, data) VALUES (?, ?, ?, ?, ?)', tab, id, pos, text(next[DATE_COL]), JSON.stringify(next));
      fresh.add(id);
      added += 1;
    }
  }
  return { updated, added };
}

function replaceOp(sql, user, tab, header, where, rows) {
  const head = ensureHead(sql, tab, header);
  const owner = head.includes(OWNER_COL);
  let removed = 0;
  for (const r of stored(sql, tab, where)) {
    const o = rowObject(head, r.data);
    if (!o[head[0]]) continue;
    if (matches(o, where) && mine(user, head, o)) {
      sql('DELETE FROM rows WHERE tab = ? AND id = ?', tab, r.id);
      removed += 1;
    }
  }
  let pos = maxPos(sql, tab);
  for (const given of rows) {
    const row = { ...(given || {}) };
    if (owner && !user.admin) row[OWNER_COL] = user.name;
    const id = text(row[head[0]]);
    if (!id) throw fail('id');
    const next = toRow(head, row, null);
    pos += 1;
    // 同じ ID が残っていれば（where の外・ほかの人の行）、シートでは行が2つになる。ここでは新しい行で置き換える
    sql('INSERT INTO rows (tab, id, pos, d, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tab, id) DO UPDATE SET pos = excluded.pos, d = excluded.d, data = excluded.data',
      tab, id, pos, text(next[DATE_COL]), JSON.stringify(next));
  }
  return { removed, added: rows.length };
}

/** op を1つ実行する（シートの runOp_ と同じ形・同じ結果）。エラーは Error('admin') など、シートと同じ印。 */
export function runTableOp(sql, user, op) {
  const tab = String(op?.tab || '');
  if (!/^[^/\\?*[\]:]{1,40}$/.test(tab)) throw fail('tab');
  if (tab === USER_TAB) throw fail('admin');
  const where = op.where && typeof op.where === 'object' ? op.where : null;
  if (op.op === 'read') return readOp(sql, user, tab, where);
  const header = cleanHeader(op.header);
  const rows = Array.isArray(op.rows) ? op.rows : [];
  if (op.op === 'upsert') return upsertOp(sql, user, tab, header, rows, where, op.onlyExisting === true);
  if (op.op === 'replace') {
    if (!where || !Object.keys(where).length) throw fail('where');
    return replaceOp(sql, user, tab, header, where, rows);
  }
  throw fail('op');
}

/** タブの中身を、シートから読んだ行（{列: 値}。列の順が見出し）でまるごと入れ替える。 */
export function importTab(sql, tab, rows) {
  sql('DELETE FROM rows WHERE tab = ?', tab);
  if (!rows.length) return 0;
  const head = Object.keys(rows[0]);
  sql('INSERT INTO heads (tab, head) VALUES (?, ?) ON CONFLICT (tab) DO UPDATE SET head = excluded.head', tab, JSON.stringify(head));
  let pos = 0;
  for (const row of rows) {
    const id = text(row[head[0]]);
    if (!id) continue;
    const next = rowObject(head, row);
    pos += 1;
    sql('INSERT INTO rows (tab, id, pos, d, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tab, id) DO UPDATE SET pos = excluded.pos, d = excluded.d, data = excluded.data',
      tab, id, pos, text(next[DATE_COL]), JSON.stringify(next));
  }
  return pos;
}

export const countRows = (sql, tab) => Number(sql('SELECT COUNT(*) AS n FROM rows WHERE tab = ?', tab)[0].n);
