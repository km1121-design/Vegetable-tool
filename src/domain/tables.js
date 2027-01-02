/**
 * シートのタブと列（ここが正）。シートの汎用スクリプトは、書くときに足りない列を自動で足す。
 * 1列目は ID（同じ ID は上書き）。「名前」の列があるタブは、管理者でなければ自分の行だけ読める・書ける。
 */

export const STOPS = {
  tab: '配送',
  header: ['配送ID', '日付', 'コース', '順番', '便', '会社名', '住所', '備考', '追加', '完了時刻', '完了者', '施錠確認', '個数', '積み込み'],
};

export const PAYS = {
  tab: '日当',
  header: ['日当ID', '日付', '名前', 'コース', '予定件数', '完了件数', '出発', '終了', '更新日時'],
};

export const NOTES = {
  tab: '注意点',
  header: ['配送先キー', '会社名', '注意点', '更新者', '更新日時', '写真', '鍵', '位置', '標準の備考'],
};

/** 納品の個数：1〜999 の整数。空・読めない値は 1（入力なしは1個）。全角の数字も受け付ける。 */
export function cleanCount(value) {
  const n = Math.floor(Number(String(value ?? '').normalize('NFKC').trim()));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 999) : 1;
}

/** シートの行（{列名: 文字}）→ 画面に返す配送先。 */
export function stopFromRow(r) {
  return {
    id: String(r['配送ID'] ?? ''),
    date: String(r['日付'] ?? ''),
    course: String(r['コース'] ?? ''),
    order: Number(r['順番']) || 0,
    run: String(r['便'] ?? ''),
    name: String(r['会社名'] ?? ''),
    address: String(r['住所'] ?? ''),
    note: String(r['備考'] ?? ''),
    added: String(r['追加'] ?? '') === '追加',
    doneAt: String(r['完了時刻'] ?? ''),
    doneBy: String(r['完了者'] ?? ''),
    lockAt: String(r['施錠確認'] ?? ''),
    // 納品する個数（入力が無ければ 1）と、積み込みを確かめた時刻（"HH:MM"。まだなら ''）
    count: cleanCount(r['個数']),
    loadAt: String(r['積み込み'] ?? ''),
  };
}

/** 配送先 → シートの行。 */
export function stopToRow(s, date) {
  return {
    配送ID: s.id,
    日付: date,
    コース: s.course ?? '',
    順番: String(s.order ?? ''),
    便: s.run ?? '',
    会社名: s.name ?? '',
    住所: s.address ?? '',
    備考: s.note ?? '',
    追加: s.added ? '追加' : '',
    完了時刻: s.doneAt ?? '',
    完了者: s.doneBy ?? '',
    施錠確認: s.lockAt ?? '',
    個数: cleanCount(s.count) > 1 ? String(cleanCount(s.count)) : '',
    積み込み: s.loadAt ?? '',
  };
}

/** コースの一覧（事務所がシートで足す・外す）。1列目がコース名。 */
export const COURSE_TAB = {
  tab: 'コース',
  header: ['コース', '曜日'],
};

export const ORDERS = {
  tab: '並び順',
  // 並びキーは「コース|便」。順番は配送先キーを改行でつないだもの
  header: ['並びキー', 'コース', '便', '順番', '更新者', '更新日時'],
};

export function orderFromRow(r) {
  return {
    key: String(r['並びキー'] ?? ''),
    list: String(r['順番'] ?? '').split('\n').map((k) => k.trim()).filter(Boolean),
  };
}

export function noteFromRow(r) {
  return {
    key: String(r['配送先キー'] ?? ''),
    name: String(r['会社名'] ?? ''),
    text: String(r['注意点'] ?? ''),
    by: String(r['更新者'] ?? ''),
    at: String(r['更新日時'] ?? ''),
    // 写真はドライブのファイル ID を「,」でつないで持つ
    photos: String(r['写真'] ?? '').split(',').map((id) => id.trim()).filter(Boolean),
    // 鍵の印を手で決めたとき：「あり」「なし」。空なら備考・注意点の言葉で自動
    lock: String(r['鍵'] ?? '').trim(),
    // 道案内の行き先を住所の代わりに使う位置（「緯度,経度」）。空なら住所
    pin: String(r['位置'] ?? '').trim(),
    // 標準の備考：配送リストを取り込むたびに更新する。リストに備考が無い日はこれを使う（src/domain/day.js）
    standard: String(r['標準の備考'] ?? ''),
  };
}

export function payFromRow(r) {
  return {
    date: String(r['日付'] ?? ''),
    name: String(r['名前'] ?? ''),
    course: String(r['コース'] ?? ''),
    planned: Number(r['予定件数']) || 0,
    done: Number(r['完了件数']) || 0,
    start: String(r['出発'] ?? ''),
    end: String(r['終了'] ?? ''),
  };
}
