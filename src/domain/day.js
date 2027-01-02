/**
 * その日の配送先の組み立て（決まった計算）。シートへの読み書きは API 側で行う。
 */

export const newStopId = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** 前回の配送先の写しか（api/day の copy=1 で入れた行。ID が「f＋日付」で始まる）。 */
export const isCopied = (s) => /^f\d{8}/.test(String(s?.id ?? ''));

const sameKey = (s) => `${s.name}|${s.address}`;
const renumber = (list) => list.map((s, i) => ({ ...s, order: i + 1 }));

/**
 * 読み込んだ配送リストでその日を置き換える。
 * すでに完了にした配送先は（会社名と住所が同じなら）完了のまま残し、手で足した配送先は最後に残す。
 */
export function mergeLoaded(old, picked, { course, newId = newStopId } = {}) {
  const done = new Map((old ?? []).filter((s) => s.doneAt).map((s) => [sameKey(s), s]));
  // 積み込みのチェックと個数も、同じ店なら残す（積み込んだあとでリストを読み込み直しても消えない）
  const before = new Map((old ?? []).map((s) => [sameKey(s), s]));
  const keys = new Set();
  const next = (picked ?? []).map((s) => {
    keys.add(sameKey(s));
    const d = done.get(sameKey(s));
    return { id: newId(), course, run: s.run ?? '', name: s.name, address: s.address, note: s.note ?? '', added: false, doneAt: d?.doneAt ?? '', doneBy: d?.doneBy ?? '', lockAt: d?.lockAt ?? '', count: before.get(sameKey(s))?.count ?? 1, loadAt: before.get(sameKey(s))?.loadAt ?? '' };
  });
  // 手で足した配送先は、足したときの番号の位置に残す（読み込む前に足していても最後に回さない）
  const added = (old ?? []).filter((s) => s.added && !keys.has(sameKey(s))).sort((a, b) => a.order - b.order);
  for (const s of added) {
    const pos = Math.max(0, Math.min(next.length, (Number(s.order) || next.length + 1) - 1));
    next.splice(pos, 0, { ...s, course, run: s.run || next[pos]?.run || next[pos - 1]?.run || '' });
  }
  return renumber(next);
}

/** 便の並び（1便→2便→…、便の無い配送先は最後）。 */
const runRank = (run) => (/^(\d+)便$/.test(run ?? '') ? Number(/^(\d+)/.exec(run)[1]) : Infinity);

/**
 * 1便・2便を別々の配送リストで取り込むとき：その便（run）の分だけを読み込んだ内容に置き換え、ほかの便はそのまま残す。
 * 置き換える便の中では mergeLoaded と同じく、完了にした分は完了のまま、手で足した分は残す。
 * 並びは便の順（1便→2便→…。便の無い配送先は最後）。便の中の順番は今のまま。
 */
export function mergeRun(old, picked, run, { course, newId = newStopId } = {}) {
  const list = [...(old ?? [])].sort((a, b) => a.order - b.order);
  const mine = list.filter((s) => (s.run ?? '') === run);
  const others = list.filter((s) => (s.run ?? '') !== run);
  const replaced = mergeLoaded(mine, (picked ?? []).map((s) => ({ ...s, run })), { course, newId }).map((s) => ({ ...s, run: s.run || run }));
  const all = [...others, ...replaced];
  const runs = [...new Set(all.map((s) => s.run ?? ''))].sort((a, b) => runRank(a) - runRank(b));
  return renumber(runs.flatMap((r) => all.filter((s) => (s.run ?? '') === r)));
}

/**
 * 1件足す。after 番目の次に入れる（0 なら先頭、空なら最後）。同じ ID がもうあれば何もしない（送り直し対策）。
 * 返り値 null は「変更なし」。
 */
/**
 * 配送先を消す（急にコースが変わったときなど）。完了済みは消さない（先に完了を戻す）。
 * 返り値 {next, removed, done}：next は残りを詰めて番号を振り直したリスト。
 */
export function removeStops(old, ids) {
  const want = new Set(ids);
  const list = [...(old ?? [])].sort((a, b) => a.order - b.order);
  const done = list.filter((s) => want.has(s.id) && s.doneAt).length;
  const removed = list.filter((s) => want.has(s.id) && !s.doneAt).length;
  return { next: renumber(list.filter((s) => !(want.has(s.id) && !s.doneAt))), removed, done };
}

export function insertStop(old, stop, { after = '', at = '', course } = {}) {
  const list = [...(old ?? [])].sort((a, b) => a.order - b.order);
  if (list.some((s) => s.id === stop.id)) return null;
  // at：何番目に入れるか（1 なら先頭）。after：何番の次か（前からの書き方）。どちらも空なら最後
  const empty = (v) => v === '' || v === null || v === undefined;
  const want = !empty(at) ? Number(at) - 1 : !empty(after) ? Number(after) : list.length;
  const pos = Math.max(0, Math.min(list.length, want));
  const useCourse = list[0]?.course || course;
  // 1便・2便のある日は、入れた位置の便にする（先頭なら1件目の便、ほかは前の店の便）
  const run = (pos > 0 ? list[pos - 1] : list[0])?.run ?? '';
  list.splice(pos, 0, { ...stop, run: stop.run || run, course: useCourse, added: true, doneAt: '', doneBy: '', lockAt: '' });
  return renumber(list.map((s) => ({ ...s, course: s.course || useCourse })));
}

/** 並び順の標準のキー（コースと便ごと）。 */
export const orderKey = (course, run) => `${course ?? ''}|${run ?? ''}`;

/**
 * 保存した並び順（標準）を当てる。便ごとに、標準に載っている店どうしだけを、
 * それらが元いた位置（枠）の中で標準の順に並べ替える。標準に無い店は動かさない。
 * orders: [{key, list: [配送先キー…]}]、keyOf: 店名 → 配送先キー
 */
export function applySavedOrder(list, orders, course, keyOf) {
  const byKey = new Map((orders ?? []).filter((o) => o?.key).map((o) => [o.key, o.list ?? []]));
  const out = [...(list ?? [])];
  for (const run of new Set(out.map((s) => s.run ?? ''))) {
    const saved = byKey.get(orderKey(course, run));
    if (!saved?.length) continue;
    const rank = new Map();
    saved.forEach((k, i) => { if (!rank.has(k)) rank.set(k, i); });
    const slots = [];
    out.forEach((s, i) => { if ((s.run ?? '') === run && rank.has(keyOf(s.name))) slots.push(i); });
    const items = slots.map((i) => out[i]).sort((a, b) => rank.get(keyOf(a.name)) - rank.get(keyOf(b.name)));
    slots.forEach((pos, j) => { out[pos] = items[j]; });
  }
  return out;
}

/**
 * 配送先を指定の番号（1 から）へ動かす。1便・2便のある日は、その便の中だけ（便の端で止める）。
 * 返り値 {list, changed}：list は番号を振り直した全体、changed は番号が変わった配送先。
 */
export function moveStopTo(old, id, to) {
  const list = [...(old ?? [])].sort((a, b) => a.order - b.order);
  const from = list.findIndex((s) => s.id === id);
  if (from < 0) return null;
  const me = list[from];
  const same = list.map((s, i) => ((s.run ?? '') === (me.run ?? '') ? i : -1)).filter((i) => i >= 0);
  const target = Math.max(same[0], Math.min(same.at(-1), Number(to) - 1));
  list.splice(from, 1);
  list.splice(target, 0, me);
  const next = renumber(list);
  const before = new Map((old ?? []).map((s) => [s.id, s.order]));
  return { list: next, changed: next.filter((s) => before.get(s.id) !== s.order), at: target + 1 };
}

/**
 * 急な追加の候補：これまでに配送リスト・急な追加で入った店（同じ店は1つ。いちばん新しい日の住所・備考）。
 * 住所が空や「不明」のときは、ほかの日の住所があればそちらを使う。新しい日の店ほど前。
 * stops: [{date, name, address, note}]、keyOf: 店名 → 配送先キー
 */
export function placeBook(stops, keyOf, limit = 500) {
  const unknown = (a) => !String(a ?? '').trim() || /^(不明|未定|\?|？)$/.test(String(a).trim());
  const byKey = new Map();
  const sorted = [...(stops ?? [])].filter((s) => s?.name).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  for (const s of sorted) {
    const key = keyOf(s.name);
    if (!key) continue;
    const have = byKey.get(key);
    if (!have) byKey.set(key, { name: s.name, address: unknown(s.address) ? '' : s.address, note: s.note ?? '', date: s.date });
    else if (!have.address && !unknown(s.address)) have.address = s.address;
  }
  return [...byKey.values()].slice(0, limit).map(({ name, address, note }) => ({ name, address, note }));
}

/**
 * 前回の配送先：そのコースの、date より前でいちばん新しい日のリスト（順番どおり）。
 * 同じ曜日の日があればその中でいちばん新しい日、無ければ曜日を問わずいちばん新しい日。
 * その日だけの急な追加（added）は入れない。
 * stops: [{date, course, order, run, name, address, note, added}]、courseOf: 配送先 → コース名
 * @returns {{ date: string, stops: object[] } | null}
 */
export function lastCourseList(stops, date, course, courseOf = (s) => s.course) {
  const weekday = (d) => new Date(`${d}T00:00:00Z`).getUTCDay();
  const mine = (stops ?? []).filter((s) => s?.name && s.date && s.date < date && !s.added && courseOf(s) === course);
  if (!mine.length) return null;
  const dates = [...new Set(mine.map((s) => s.date))].sort().reverse();
  const from = dates.find((d) => weekday(d) === weekday(date)) ?? dates[0];
  const list = mine.filter((s) => s.date === from).sort((a, b) => a.order - b.order);
  return { date: from, stops: list.map((s) => ({ run: s.run ?? '', name: s.name, address: s.address ?? '', note: s.note ?? '' })) };
}

/*
 * 標準の備考：店ごとに1つ持つ備考。配送リストを取り込むたびに、その日の備考で更新する。
 *   - その日のリストに備考が無い店 … 標準の備考を入れる
 *   - その日の備考が時間だけ（「14時まで」）… 時間はその日のもの、入れ方・鍵などは標準から足す
 *     （コース表によっては時間しか書いていないので、それでキーボックスなどを消してしまわないように）
 *   - それ以外 … その日の備考をそのまま使い、標準も新しくする（古い鍵の番号などを混ぜない）
 */
const tidy = (note) => String(note ?? '').replace(/\r/g, '').trim();
const squash = (text) => text.normalize('NFKC').replace(/\s/g, '').replace(/[~～]/g, '〜');
const TIME_RE = /(午前|午後)?\d{1,2}(:\d{2}|時半|時(\d{1,2}分)?)/g;
/** 時間の指定だけの言葉か（「14時まで」「11時目安」「納品時間7:30〜11:30」「14時までに納品する」）。 */
function onlyTime(text) {
  const t = squash(text);
  const rest = t.replace(TIME_RE, '');
  return rest !== t && !rest.replace(/納品時間|納品する|納品|まで|目安|ごろ|頃|土日|土曜|日曜|平日|必着|指定|に|は|[〜\-(),、。:・]/g, '');
}
/** 標準の備考から、時間の指定を除いた残り。 */
function withoutTime(note) {
  return tidy(note).split('\n').map((line) => line.split(/[ \u3000]+/).filter((w) => w && !onlyTime(w)).join(' ')).filter(Boolean).join('\n');
}
/** その日の備考と標準の備考から、使う備考（＝次の標準）を決める。 */
export function combineNote(standard, today) {
  const std = tidy(standard);
  const now = tidy(today);
  if (!now) return std;
  if (!std || !onlyTime(now)) return now;
  const rest = withoutTime(std);
  if (!rest) return now;
  // 時間も標準と同じなら、標準の書き方のまま
  return std.split(/\s+/).some((w) => squash(w) === squash(now)) ? std : `${now}\n${rest}`;
}
/**
 * 店ごとの標準の備考（key → 備考）。stored（「注意点」タブの「標準の備考」）があればそれ。
 * まだ無い店は、過去に取り込んだリストを古い順にたどって決める（前回の写しの行は見ない）。
 */
export function standardNotes(past, stored, keyOf) {
  const out = new Map();
  const rows = [...(past ?? [])].filter((s) => s?.name && tidy(s.note) && !isCopied(s)).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  for (const s of rows) {
    const key = keyOf(s.name);
    if (key) out.set(key, combineNote(out.get(key), s.note));
  }
  for (const n of stored ?? []) if (n?.key && tidy(n.standard)) out.set(n.key, tidy(n.standard));
  return out;
}
/**
 * 取り込む配送先に標準の備考を当てる。
 * @returns {{ stops: object[], filled: number, next: Map<string,{name:string,note:string}> }} next：新しい標準の備考
 */
export function applyStandard(stops, standard, keyOf) {
  let filled = 0;
  const next = new Map();
  const out = (stops ?? []).map((s) => {
    const key = keyOf(s.name);
    const note = combineNote(standard.get(key), s.note);
    if (key && note) next.set(key, { name: s.name, note });
    if (note === tidy(s.note)) return s;
    filled += 1;
    return { ...s, note, notePast: true };
  });
  return { stops: out, filled, next };
}
