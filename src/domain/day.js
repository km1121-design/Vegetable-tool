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
export function insertStop(old, stop, { after = '', course } = {}) {
  const list = [...(old ?? [])].sort((a, b) => a.order - b.order);
  if (list.some((s) => s.id === stop.id)) return null;
  const pos = after === '' || after === null || after === undefined ? list.length : Math.max(0, Math.min(list.length, Number(after)));
  const useCourse = list[0]?.course || course;
  list.splice(pos, 0, { ...stop, course: useCourse, added: true, doneAt: '', doneBy: '', lockAt: '' });
  return renumber(list.map((s) => ({ ...s, course: s.course || useCourse })));
}
