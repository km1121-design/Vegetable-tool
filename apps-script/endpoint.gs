/**
 * シートを保存先にする受け口（Google Apps Script のウェブアプリ）。汎用の作り。
 *
 * このスクリプトは「表を読む・書く」と「権限の確認」だけを受け持つ。業務の決まり（配送先の置き換え・
 * 完了・注意点・日当の計算など）はサーバー（API）側にあるので、機能を足してもふつうは貼り直さなくてよい。
 * タブや列が足りなければ自動で足す。
 *
 * 使い方
 *   1. 保存先にするスプレッドシートで「拡張機能 → Apps Script」を開き、この全文を貼る
 *   2. 「プロジェクトの設定 → スクリプト プロパティ」に、プロパティ TOKEN ＝ 長くて推測できない合言葉 を足す
 *      （ホスティングの APPS_SCRIPT_TOKEN と同じもの。合言葉はコードに書かない）
 *   3. 「デプロイ → 新しいデプロイ → ウェブアプリ」実行ユーザー: 自分 / アクセスできるユーザー: 全員
 *   4. 出てきた URL をホスティングの APPS_SCRIPT_URL に入れる
 *   書き換えたら「デプロイを管理 → 編集 → バージョン: 新しいバージョン」で出し直す（URL は変わらない）
 *   GitHub Actions（.github/workflows/apps-script.yml）を設定していれば、main に入った時点で自動で書き換え・出し直しされる
 *
 * 権限の約束（サーバー側でも確かめる。ここは二重の守り）
 *   - 「利用者」タブ（利用コードがある）は、読むことも書くこともできない
 *   - 「名前」の列があるタブ（日当など）は、管理者でない人は自分の名前の行だけ読める・書ける
 *
 * 写真（v4）：配送先の注意点に付ける写真は、この Google アカウントのドライブの「縁 野菜配送 写真」フォルダに置く。
 *   読む・消すのはこのフォルダの中のファイルだけ（ほかのファイルは読めない）。
 *   フォルダは ID で覚える（v5。スクリプト プロパティ PHOTO_FOLDER_ID）ので、名前を変えても移しても大丈夫。
 *   はじめて使う前に、エディタで setupPhotos を1回実行して「許可」を押す（ドライブを使う許可が要る）。
 *
 * いま使っているタブ（列の一覧はサーバー側 src/domain/tables.js が正）
 *   利用者 / 配送 / 日当 / 注意点
 * 配送タブにはキーボックスの番号なども入る。シートの共有先は必要な人だけにする。
 *
 * 合言葉はスクリプト プロパティとホスティングの環境変数にだけ置く。コード・GitHub・チャットには書かない。
 */

const SCRIPT_VERSION = 6;

/** 合言葉。コードには書かず、スクリプト プロパティ TOKEN から読む（自動で書き換えても消えないように）。 */
function token_() {
  return String(PropertiesService.getScriptProperties().getProperty('TOKEN') || '').trim();
}

const USER_TAB = '利用者';
const USER_HEADER = ['名前', '利用コード', '有効', '区分', 'メモ'];
/** この列があるタブは、管理者でなければ自分の行だけ。 */
const OWNER_COL = '名前';

/** 「有効」列で停止を意味する値。空欄は有効。 */
const DISABLED_VALUES = ['false', '×', '✕', 'x', '停止', '無効', '0', 'いいえ', 'no', 'off'];

function doGet() {
  return json_({ ok: true, version: SCRIPT_VERSION, ready: token_() !== '' });
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'body' });
  }
  const token = token_();
  if (!token || body.token !== token) return json_({ ok: false, error: 'token' });

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const user = userOf_(body.code);
    if (!user) return json_({ ok: false, error: 'user' });
    switch (body.action) {
      case 'login': return json_({ ok: true, user: user.name, admin: user.admin });
      // ops を順に実行する（1回の呼び出し・1つのロックの中で）。結果は ops と同じ順の配列
      case 'run': {
        const ops = Array.isArray(body.ops) ? body.ops : [];
        const results = [];
        for (let i = 0; i < ops.length; i += 1) results.push(runOp_(user, ops[i] || {}));
        return json_({ ok: true, results: results });
      }
      default: return json_({ ok: false, error: 'action' });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

/* ---------- 利用者 ---------- */

function normalizeCode_(code) {
  return String(code == null ? '' : code)
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) - 0xfee0); })
    .replace(/[\s　-]/g, '');
}

function userOf_(code) {
  const wanted = normalizeCode_(code);
  if (!wanted) return null;
  const sheet = tab_(USER_TAB, USER_HEADER);
  const last = sheet.getLastRow();
  if (last < 2) return null;
  const rows = sheet.getRange(2, 1, last - 1, USER_HEADER.length).getValues();
  for (let i = 0; i < rows.length; i += 1) {
    const name = String(rows[i][0] || '').trim();
    if (normalizeCode_(rows[i][1]) !== wanted) continue;
    const enabled = rows[i][2] !== false && DISABLED_VALUES.indexOf(String(rows[i][2]).trim().toLowerCase()) < 0;
    if (!name || !enabled) return null;
    return { name: name, admin: String(rows[i][3] || '').trim() === '管理者' };
  }
  return null;
}

/* ---------- 表の読み書き ---------- */

/**
 * op の形
 *   {op:'read',    tab, where?}                              … 行を {列名: 値} の配列で返す
 *   {op:'upsert',  tab, header, rows, where?, onlyExisting?}  … 1列目（ID）が同じ行は、渡した列だけ書き換え。無ければ足す
 *   {op:'replace', tab, header, where, rows}                  … where に合う行を消して rows を足す
 * where は {列名: 値}。すべて同じ行だけが対象。
 */
function runOp_(user, op) {
  if (op.op === 'filePut') return filePut_(op);
  if (op.op === 'fileGet') return fileGet_(op);
  if (op.op === 'fileDelete') return fileDelete_(op);
  const tabName = String(op.tab || '');
  if (!/^[^\/\\?*\[\]:]{1,40}$/.test(tabName)) throw new Error('tab');
  if (tabName === USER_TAB) throw new Error('admin');
  const where = op.where && typeof op.where === 'object' ? op.where : null;
  if (op.op === 'read') return readOp_(user, tabName, where);
  const header = cleanHeader_(op.header);
  const rows = Array.isArray(op.rows) ? op.rows : [];
  if (op.op === 'upsert') return upsertOp_(user, tabName, header, rows, where, op.onlyExisting === true);
  if (op.op === 'replace') {
    if (!where || !Object.keys(where).length) throw new Error('where');
    return replaceOp_(user, tabName, header, where, rows);
  }
  throw new Error('op');
}

/* ---------- 写真（ドライブの決まったフォルダだけ） ---------- */

const PHOTO_FOLDER = '縁 野菜配送 写真';
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
/** 1枚の上限（base64 の長さ。元の大きさで約 2.2MB）。 */
const PHOTO_MAX = 3000000;

/** エディタで1回実行して、ドライブを使う許可を出す（フォルダもこのとき作る）。 */
/**
 * エディタで1回実行して、ドライブを使う許可を出す（v6）。
 * フォルダを見つける・作るだけでなく、試しのファイルを作ってすぐごみ箱に移し、
 * 「作る・消す」の許可まであるかを確かめる。足りなければ、その場で分かる文でエラーにする。
 * 実行するのは、ウェブアプリを「デプロイした人」（アプリはその人として動く）。
 */
function setupPhotos() {
  const folder = photoFolder_();
  try {
    const probe = folder.createFile(Utilities.newBlob([0], 'image/jpeg', '動作確認（自動で消えます）.jpg'));
    probe.setTrashed(true);
  } catch (err) {
    throw new Error('ドライブに写真を作る許可がありません。デプロイした人のアカウントで実行しているか確かめてください。Google アカウントの「サードパーティのアプリとサービス」でこのスクリプトのアクセス権を削除し、もう一度実行して、許可画面で「Google ドライブのすべてのファイルの表示、編集、作成、削除」にもチェックを付けてください。もとのエラー: ' + err);
  }
  Logger.log('写真のフォルダ: ' + folder.getName() + '（作る・消すまで確認しました）');
}

/**
 * 写真のフォルダ。ID をスクリプト プロパティ PHOTO_FOLDER_ID に覚えて、ID で開く
 * （名前を変えても・移しても・同じ名前のフォルダがほかにあっても大丈夫なように）。
 * 覚えた ID が無いときは、名前で探したもの（v4 で作ったフォルダ）を使い、無ければ作る。
 * 覚えたフォルダが消えた・ごみ箱に入ったときは、作り直して覚え直す。
 */
function photoFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('PHOTO_FOLDER_ID');
  if (id) {
    try {
      const folder = DriveApp.getFolderById(id);
      if (!folder.isTrashed()) return folder;
    } catch (err) {
      // 消えていたら下で作り直す
    }
  }
  let folder = null;
  if (!id) {
    const found = DriveApp.getFoldersByName(PHOTO_FOLDER);
    while (found.hasNext()) {
      const candidate = found.next();
      if (!candidate.isTrashed()) { folder = candidate; break; }
    }
  }
  if (!folder) folder = DriveApp.createFolder(PHOTO_FOLDER);
  props.setProperty('PHOTO_FOLDER_ID', folder.getId());
  return folder;
}

/** 写真のフォルダの中のファイルだけ返す。ほかのファイルなら断る。 */
function photoFile_(id) {
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(String(id || ''))) throw new Error('id');
  const file = DriveApp.getFileById(String(id));
  const folderId = photoFolder_().getId();
  const parents = file.getParents();
  while (parents.hasNext()) if (parents.next().getId() === folderId) return file;
  throw new Error('admin');
}

function filePut_(op) {
  const mime = String(op.mime || '');
  const data = String(op.data || '');
  if (PHOTO_TYPES.indexOf(mime) < 0) throw new Error('mime');
  if (!data || data.length > PHOTO_MAX || !/^[A-Za-z0-9+/=]+$/.test(data)) throw new Error('size');
  const name = String(op.name || 'photo').replace(/[\\/:*?"<>|]/g, '_').slice(0, 100);
  const file = photoFolder_().createFile(Utilities.newBlob(Utilities.base64Decode(data), mime, name));
  return { id: file.getId() };
}

function fileGet_(op) {
  const file = photoFile_(op.id);
  return { mime: file.getMimeType(), data: Utilities.base64Encode(file.getBlob().getBytes()) };
}

function fileDelete_(op) {
  photoFile_(op.id).setTrashed(true);
  return { ok: true };
}

function cleanHeader_(header) {
  const list = (Array.isArray(header) ? header : []).map(function (h) { return String(h || '').trim(); }).filter(Boolean);
  if (!list.length) throw new Error('header');
  return list;
}

/** タブを開いて、見出しと全行を返す。足りない列は見出しの最後に足す。 */
function table_(name, header) {
  const sheet = tab_(name, header);
  const lastCol = Math.max(sheet.getLastColumn(), 1);
  let head = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h || '').trim(); });
  while (head.length && !head[head.length - 1]) head.pop();
  if (header) {
    const missing = header.filter(function (h) { return head.indexOf(h) < 0; });
    if (missing.length) {
      sheet.getRange(1, head.length + 1, 1, missing.length).setValues([missing]);
      head = head.concat(missing);
    }
  }
  const last = sheet.getLastRow();
  const values = last < 2 || !head.length ? [] : sheet.getRange(2, 1, last - 1, head.length).getValues();
  return { sheet: sheet, head: head, values: values };
}

function rowObject_(head, r) {
  const o = {};
  for (let j = 0; j < head.length; j += 1) if (head[j]) o[head[j]] = cellText_(r[j]);
  return o;
}

function matches_(obj, where) {
  if (!where) return true;
  const keys = Object.keys(where);
  for (let i = 0; i < keys.length; i += 1) if (String(obj[keys[i]] == null ? '' : obj[keys[i]]) !== String(where[keys[i]])) return false;
  return true;
}

/** 管理者でない人が、この行を読める・書けるか（「名前」の列があるタブだけ制限）。 */
function mine_(user, head, obj) {
  return user.admin || head.indexOf(OWNER_COL) < 0 || obj[OWNER_COL] === user.name;
}

function readOp_(user, name, where) {
  // まだ無いタブは作らずに空で返す（作るのは書くときだけ。見出しが決まらないため）
  if (!SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name)) return { rows: [] };
  const t = table_(name, null);
  const rows = [];
  for (let i = 0; i < t.values.length; i += 1) {
    const o = rowObject_(t.head, t.values[i]);
    if (!String(o[t.head[0]] || '')) continue;
    if (!mine_(user, t.head, o) || !matches_(o, where)) continue;
    rows.push(o);
  }
  return { rows: rows };
}

function toRow_(head, obj, base) {
  return head.map(function (h, j) {
    if (Object.prototype.hasOwnProperty.call(obj, h)) return obj[h] == null ? '' : obj[h];
    return base ? base[j] : '';
  });
}

function upsertOp_(user, name, header, rows, where, onlyExisting) {
  const t = table_(name, header);
  const key = t.head[0];
  const index = {};
  for (let i = 0; i < t.values.length; i += 1) index[cellText_(t.values[i][0])] = i;
  const owner = t.head.indexOf(OWNER_COL) >= 0;
  const added = [];
  let updated = 0;
  for (let k = 0; k < rows.length; k += 1) {
    const row = rows[k] || {};
    const id = String(row[key] == null ? '' : row[key]);
    if (!id) throw new Error('id');
    if (owner && !user.admin) row[OWNER_COL] = user.name;
    const at = index[id];
    if (at === -1) throw new Error('id');
    if (at !== undefined) {
      const old = rowObject_(t.head, t.values[at]);
      if (!mine_(user, t.head, old)) throw new Error('admin');
      if (!matches_(old, where)) continue;
      const next = toRow_(t.head, row, t.values[at]);
      t.values[at] = next;
      t.sheet.getRange(at + 2, 1, 1, t.head.length).setValues([next]);
      updated += 1;
    } else if (!onlyExisting) {
      added.push(toRow_(t.head, row, null));
      index[id] = -1;
    }
  }
  if (added.length) {
    const start = t.values.length + 2;
    ensureRows_(t.sheet, start + added.length - 1);
    t.sheet.getRange(start, 1, added.length, t.head.length).setValues(added);
  }
  return { updated: updated, added: added.length };
}

function replaceOp_(user, name, header, where, rows) {
  const t = table_(name, header);
  const owner = t.head.indexOf(OWNER_COL) >= 0;
  const keep = [];
  let removed = 0;
  for (let i = 0; i < t.values.length; i += 1) {
    const o = rowObject_(t.head, t.values[i]);
    if (!String(o[t.head[0]] || '')) continue;
    if (matches_(o, where) && mine_(user, t.head, o)) { removed += 1; continue; }
    keep.push(t.values[i]);
  }
  const next = rows.map(function (r) {
    const row = r || {};
    if (owner && !user.admin) row[OWNER_COL] = user.name;
    if (!String(row[t.head[0]] == null ? '' : row[t.head[0]])) throw new Error('id');
    return toRow_(t.head, row, null);
  });
  const all = keep.concat(next);
  ensureRows_(t.sheet, all.length + 1);
  if (all.length) t.sheet.getRange(2, 1, all.length, t.head.length).setValues(all);
  if (t.values.length > all.length) t.sheet.getRange(2 + all.length, 1, t.values.length - all.length, t.head.length).clearContent();
  return { removed: removed, added: next.length };
}

/* ---------- 共通 ---------- */

/** タブを開く。無ければ見出しつきで作る（日付・時刻・コードが勝手に変換されないよう、書式なしテキストにする）。 */
function tab_(name, header) {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = book.getSheetByName(name);
  if (!sheet) {
    sheet = book.insertSheet(name);
    sheet.getRange(1, 1, sheet.getMaxRows(), header.length).setNumberFormat('@');
    sheet.appendRow(header);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/** シートの行数が足りなければ足す（足した行は上の行の書式を引き継ぐ）。 */
function ensureRows_(sheet, rows) {
  const max = sheet.getMaxRows();
  if (max < rows) sheet.insertRowsAfter(max, rows - max + 200);
}

/** セルの値を文字にする。シートが日付・時刻に変えてしまった値も YYYY-MM-DD / HH:mm / YYYY-MM-DD HH:mm に戻す。 */
function cellText_(value) {
  if (value instanceof Date) {
    const tz = Session.getScriptTimeZone();
    if (value.getFullYear() < 1900) return Utilities.formatDate(value, tz, 'HH:mm');
    const time = Utilities.formatDate(value, tz, 'HH:mm');
    return Utilities.formatDate(value, tz, 'yyyy-MM-dd') + (time === '00:00' ? '' : ' ' + time);
  }
  return value == null ? '' : String(value);
}

function json_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}
