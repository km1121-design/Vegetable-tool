/**
 * その日の配送先の組み立て（決まった計算）。シートへの読み書きは API 側で行う。
 */

export const newStopId = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const sameKey = (s) => `${s.name}|${s.address}`;
const renumber = (list) => list.map((s, i) => ({ ...s, order: i + 1 }));

/**
 * 読み込んだ配送リストでその日を置き換える。
 * すでに完了にした配送先は（会社名と住所が同じなら）完了のまま残し、手で足した配送先は最後に残す。
 */
export function mergeLoaded(old, picked, { course, newId = newStopId } = {}) {
  const done = new Map((old ?? []).filter((s) => s.doneAt).map((s) => [sameKey(s), s]));
  const keys = new Set();
  const next = (picked ?? []).map((s) => {
    keys.add(sameKey(s));
    const d = done.get(sameKey(s));
    return { id: newId(), course, run: s.run ?? '', name: s.name, address: s.address, note: s.note ?? '', added: false, doneAt: d?.doneAt ?? '', doneBy: d?.doneBy ?? '', lockAt: d?.lockAt ?? '' };
  });
  for (const s of old ?? []) {
    if (s.added && !keys.has(sameKey(s))) next.push({ ...s, course });
  }
  return renumber(next);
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

export function insertStop(old, stop, { after = '', course } = {}) {
  const list = [...(old ?? [])].sort((a, b) => a.order - b.order);
  if (list.some((s) => s.id === stop.id)) return null;
  const pos = after === '' || after === null || after === undefined ? list.length : Math.max(0, Math.min(list.length, Number(after)));
  const useCourse = list[0]?.course || course;
  list.splice(pos, 0, { ...stop, course: useCourse, added: true, doneAt: '', doneBy: '', lockAt: '' });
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
