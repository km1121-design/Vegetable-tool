/**
 * 縁 野菜配送の決まった計算（AI は使わない）。
 *   - 曜日ごとのコース
 *   - 配送リスト PDF の文字の位置から、配送先の行を組み立てる
 *   - ✔ があれば ✔ の行だけ、無ければ全部を配る
 *   - Google マップの道案内リンク
 * 画面とサーバーの両方から使えるよう、Node 専用の機能は使わない。
 */

/** 出発地点（毎回同じ）。 */
export const DEPARTURE = '〒175-0082 東京都板橋区高島平７丁目３５−３ メゾン新高島平';
/** 出発地点の呼び名（LINE の報告に使う）。 */
export const DEPARTURE_NAME = 'メゾン新高島平';

/** コースと使う曜日（0=日 … 6=土）。 */
export const COURSES = [
  { name: 'コース表', days: [1, 2, 4, 5, 6] },
  { name: '水曜コース', days: [3] },
  { name: '日曜コース', days: [0] },
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isDate = (value) => DATE_RE.test(String(value ?? '')) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

/** その日に使うコース名。 */
export function courseForDate(date) {
  if (!isDate(date)) return COURSES[0].name;
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return (COURSES.find((c) => c.days.includes(day)) ?? COURSES[0]).name;
}

export const isCourse = (name) => COURSES.some((c) => c.name === name);

const WEEK = '日月火水木金土';

/**
 * コースの一覧（シートの「コース」タブ：コース・曜日）。行の順が画面の選び方の順。
 * 曜日は「月火木金土」のように書く（空なら自動では選ばれず、手で選ぶだけ）。同じ曜日が複数あれば上の行。
 * タブが無い・有効な行が無いときは COURSES（コース表・水曜コース・日曜コース）。
 */
export function courseBook(rows) {
  const list = [];
  for (const r of rows ?? []) {
    const name = String(r?.['コース'] ?? '').trim().slice(0, 30);
    if (!name || list.some((c) => c.name === name)) continue;
    const days = [...new Set([...String(r?.['曜日'] ?? '').normalize('NFKC')].map((ch) => WEEK.indexOf(ch)).filter((d) => d >= 0))];
    list.push({ name, days });
  }
  const use = list.length ? list : COURSES;
  return {
    list: use,
    names: use.map((c) => c.name),
    has: (name) => typeof name === 'string' && use.some((c) => c.name === name),
    forDate(date) {
      if (!isDate(date)) return use[0].name;
      const day = new Date(`${date}T00:00:00Z`).getUTCDay();
      return (use.find((c) => c.days.includes(day)) ?? use[0]).name;
    },
  };
}

/** 日本時間の今の日付と時刻。 */
export function jstNow(now = Date.now()) {
  const iso = new Date(now + 9 * 3600e3).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

/* ---------- 配送リスト PDF の読み取り ---------- */

const CHECK_RE = /[✔✓☑✅]/;
const clean = (text) => String(text ?? '').replace(/[️​]/g, '').replace(/\s+/g, ' ').trim();

/** 同じ高さ（±tol）の文字をまとめて、左から並べた行にする。 */
function groupLines(items, tol = 2.5) {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const item of sorted) {
    const line = lines.at(-1);
    if (line && Math.abs(item.y - line.y) <= tol) line.items.push(item);
    else lines.push({ y: item.y, items: [item] });
  }
  for (const line of lines) line.items.sort((a, b) => a.x - b.x);
  return lines;
}

/** 左から並んだ文字のかけらを1つの文にする（離れていれば空白を入れる）。 */
function joinLine(items) {
  let text = '';
  let end = null;
  for (const item of items) {
    const gap = end === null ? 0 : item.x - end;
    if (text && gap > 0.8 && !text.endsWith(' ')) text += ' ';
    text += item.s;
    end = item.x + (Number(item.w) || 0);
  }
  return clean(text);
}

const joinLines = (items, sep) => groupLines(items).map((line) => joinLine(line.items)).filter(Boolean).join(sep);

/**
 * 表の1つのらん（備考）の行を、店ごとに分ける。表の文字は上下の真ん中にそろうので、
 * 店の高さと、その店に付けた行の真ん中とのずれが、全体でいちばん小さくなる分け方を選ぶ（順番は入れ替えない）。
 * rows・lines は上から順。返り値：lines と同じ並びの、付ける先の row。
 */
export function splitByCenter(rows, lines) {
  if (!rows.length) return lines.map(() => null);
  const sum = [0];
  for (const l of lines) sum.push(sum.at(-1) + l.y);
  // 行 from〜to-1 を row に付けたときのずれ。同じなら近いほうを選ぶ
  const cost = (row, from, to) => {
    if (from === to) return 0;
    let far = 0;
    for (let i = from; i < to; i += 1) far += Math.abs(lines[i].y - row.y);
    return (to - from) * Math.abs((sum[to] - sum[from]) / (to - from) - row.y) + far * 0.01;
  };
  // best[n]：ここまでの店で、上から n 行を分けたときの最小のずれ
  let best = lines.map(() => Infinity);
  best = [0, ...best];
  const cuts = [];
  for (const row of rows) {
    const next = best.map(() => Infinity);
    const cut = best.map(() => 0);
    for (let to = 0; to <= lines.length; to += 1) {
      for (let from = 0; from <= to; from += 1) {
        const c = best[from] + (best[from] < next[to] ? cost(row, from, to) : 0);
        if (c < next[to]) { next[to] = c; cut[to] = from; }
      }
    }
    best = next;
    cuts.push(cut);
  }
  const out = new Array(lines.length);
  let to = lines.length;
  for (let r = rows.length - 1; r >= 0; r -= 1) {
    const from = cuts[r][to];
    for (let i = from; i < to; i += 1) out[i] = rows[r];
    to = from;
  }
  return out;
}

/** 店の名前の列の見出し。配送リストによって書き方が違う（両方あるときは前のものを使う）。 */
const NAME_HEADS = ['会社名', '店舗名', '店名', '納品先', '配送先'];

/**
 * pdf.js で取り出した文字（{p: ページ, x, y: 上からの位置, w: 幅, s: 文字}）から配送先を組み立てる。
 * 見出しの「会社名・住所・備考」の位置を列の中心とし、会社名の列に文字がある高さを1件とする。
 * 返り値 {stops: [{order, run, name, address, note, checked}], checked: ✔の数, error?}
 */
export function parseListItems(rawItems) {
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .map((i) => ({ p: Number(i?.p) || 1, x: Number(i?.x), y: Number(i?.y), w: Number(i?.w) || 0, s: clean(i?.s) }))
    .filter((i) => i.s && Number.isFinite(i.x) && Number.isFinite(i.y));

  const stops = [];
  let run = '';
  let found = false;
  const pages = [...new Set(items.map((i) => i.p))].sort((a, b) => a - b);

  for (const page of pages) {
    const onPage = items.filter((i) => i.p === page);
    const lines = groupLines(onPage);
    const headerLine = lines.find((line) => {
      const text = line.items.map((i) => i.s).join('');
      return NAME_HEADS.some((w) => text.includes(w)) && text.includes('住所');
    });
    if (!headerLine) continue;

    const center = (i) => i.x + i.w / 2;
    const head = (word) => headerLine.items.find((i) => i.s.includes(word));
    // 見出しの文字が1字ずつに分かれている PDF などは位置が取れないので、この頁は読まない（落ちずに分かる文を返す）
    const nameHead = NAME_HEADS.map(head).find(Boolean);
    if (!nameHead || !head('住所')) continue;
    found = true;
    const nameX = center(nameHead);
    const addrX = center(head('住所'));
    const noteX = head('備考') ? center(head('備考')) : addrX + (addrX - nameX);
    const nameAddr = (nameX + addrX) / 2;
    const addrNote = (addrX + noteX) / 2;
    const noteRight = noteX + (noteX - addrX);

    const body = onPage.filter((i) => i.y > headerLine.y + 2);
    // 会社名の列の左端。住所の列が広いと、左にある見出しの無い列（店名の控えなど）の文字まで入ってしまうので、
    // 左の列に文字が3つ以上あるときは、その右端より右だけを会社名にする
    const leftItems = body.filter((i) => center(i) < nameX - (addrX - nameX) * 0.3);
    const leftEdge = leftItems.length >= 3 ? Math.max(...leftItems.map((i) => i.x + i.w)) : -Infinity;
    const nameLeft = Math.max(nameX - (addrX - nameX) / 2, Math.min(leftEdge + 0.5, nameX - 10));

    // 「1便→…」「2便→…」の行は区切り。配送先には入れない
    const sectionYs = [];
    const sections = [];
    for (const line of groupLines(body)) {
      const text = joinLine(line.items);
      const m = text.match(/^(\d+)\s*便\s*[→:：]/);
      if (m) { sectionYs.push(line.y); sections.push({ y: line.y, run: `${m[1]}便` }); }
    }
    const rest = body.filter((i) => !sectionYs.some((y) => Math.abs(i.y - y) <= 2.5));

    const cols = { check: [], name: [], addr: [], note: [] };
    for (const item of rest) {
      const c = center(item);
      if (c < nameLeft) { if (CHECK_RE.test(item.s)) cols.check.push(item); }
      else if (c < nameAddr) cols.name.push(item);
      else if (c < addrNote) cols.addr.push(item);
      else if (c <= noteRight) cols.note.push(item);
    }

    // 会社名のある高さ＝1件。ほかの文字は高さがいちばん近い件に付ける（区切りはまたがない）
    const rows = groupLines(cols.name).map((line) => ({ y: line.y, name: joinLine(line.items), addr: [], note: [], checked: false }));
    if (!rows.length) continue;
    const boundaryBetween = (a, b) => sectionYs.some((y) => (y > Math.min(a, b) && y < Math.max(a, b)));
    const nearest = (y) => {
      let best = null;
      for (const row of rows) {
        if (boundaryBetween(row.y, y)) continue;
        if (!best || Math.abs(row.y - y) < Math.abs(best.y - y)) best = row;
      }
      return best;
    };
    for (const item of cols.addr) nearest(item.y)?.addr.push(item);
    // 備考は行の多い店があるので、近い順ではなく「その店の高さが、備考のかたまりの真ん中になる」ように分ける。
    // 区切り（1便・2便）はまたがない
    const zoneOf = (y) => sectionYs.filter((sy) => sy < y).length;
    const noteLines = groupLines(cols.note);
    for (const zone of new Set(noteLines.map((l) => zoneOf(l.y)))) {
      const zoneRows = rows.filter((row) => zoneOf(row.y) === zone);
      const zoneLines = noteLines.filter((l) => zoneOf(l.y) === zone);
      splitByCenter(zoneRows, zoneLines).forEach((row, i) => row?.note.push(...zoneLines[i].items));
    }
    for (const item of cols.check) { const row = nearest(item.y); if (row && Math.abs(row.y - item.y) <= 6) row.checked = true; }

    // 結合されたセル（2件で1つの住所欄など）：住所が空の件は、住所欄が自分の側へはみ出している隣の件と同じにする
    const midY = (list) => (list.length ? list.reduce((sum, i) => sum + i.y, 0) / list.length : null);
    rows.forEach((row) => { row.addrY = midY(row.addr); });
    rows.forEach((row, i) => {
      if (row.addr.length) return;
      const prev = rows[i - 1];
      const next = rows[i + 1];
      const fromPrev = prev?.addr.length && prev.addrY > prev.y && !boundaryBetween(prev.y, row.y) ? prev : null;
      const fromNext = next?.addr.length && next.addrY < next.y && !boundaryBetween(next.y, row.y) ? next : null;
      const source = fromPrev && fromNext
        ? (Math.abs(fromPrev.addrY - row.y) <= Math.abs(fromNext.addrY - row.y) ? fromPrev : fromNext)
        : (fromPrev ?? fromNext);
      if (!source) return;
      row.shared = source;
    });

    for (const row of rows) {
      const section = sections.filter((s) => s.y < row.y).at(-1);
      if (section) run = section.run;
      const src = row.shared ?? row;
      const note = row.note.length ? row.note : (row.shared ? row.shared.note : []);
      stops.push({ run, name: row.name, address: joinLines(src.addr, ' '), note: joinLines(note, '\n'), checked: row.checked });
    }
  }

  if (!found) return { stops: [], checked: 0, error: '配送リストの見出し（会社名または店舗名・住所・備考）が見つかりませんでした。PDF を確かめてください。' };
  if (!stops.length) return { stops: [], checked: 0, error: '配送先を読み取れませんでした。PDF を確かめてください。' };

  stops.forEach((stop, i) => { stop.order = i + 1; });
  return { stops, checked: stops.filter((s) => s.checked).length };
}

/** ✔ が1つでもあれば ✔ の行だけ、無ければ全部。順番はリストのまま。 */
/**
 * 写真から読み取った行（または画面から送られた行）を、PDF を読んだときと同じ形にそろえる。
 * 会社名の無い行は落とす。便は「1便」の形だけ受け付ける。返り値 {stops, checked}。
 */
export function cleanRows(rows) {
  const stops = [];
  for (const r of Array.isArray(rows) ? rows.slice(0, 300) : []) {
    const name = clean(r?.name).slice(0, 100);
    if (!name) continue;
    const run = String(r?.run ?? '').normalize('NFKC').replace(/\s/g, '');
    stops.push({
      order: stops.length + 1,
      run: /^\d{1,2}便$/.test(run) ? run : '',
      name,
      address: clean(r?.address).slice(0, 200),
      note: String(r?.note ?? '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean).join('\n').slice(0, 500),
      checked: r?.checked === true,
    });
  }
  return { stops, checked: stops.filter((s) => s.checked).length };
}

export function pickStops(stops) {
  const list = Array.isArray(stops) ? stops : [];
  const anyChecked = list.some((s) => s.checked);
  return (anyChecked ? list.filter((s) => s.checked) : list).map((s, i) => ({ ...s, order: i + 1 }));
}

/** 画面から来た配送先（追加分・保存分）を整える。 */
export function cleanStop(input) {
  const name = clean(input?.name).slice(0, 100);
  if (!name) return { error: '会社名を入れてください。' };
  const address = clean(input?.address).slice(0, 200);
  if (!address) return { error: '住所を入れてください。' };
  return {
    stop: {
      name,
      address,
      note: String(input?.note ?? '').replace(/\r/g, '').split('\n').map(clean).filter(Boolean).join('\n').slice(0, 500),
      run: clean(input?.run).slice(0, 10),
    },
  };
}

/* ---------- 注意点（配送先ごと） ---------- */

/**
 * 配送先を見分けるキー。PDF によって空白や全角・半角がゆれる（「麺処かいしん六本木店」「麺処かいしん 六本木店」）ので、
 * NFKC でそろえ、空白を除き、英字は小文字にする。
 */
export function placeKey(name) {
  return String(name ?? '').normalize('NFKC').replace(/[\s\u200B\uFE0F]/g, '').toLowerCase().slice(0, 100);
}

/** 注意点の入力を整える。空なら消す扱い。 */
export function cleanNote(input) {
  const name = clean(input?.name).slice(0, 100);
  const key = placeKey(name);
  if (!key) return { error: '配送先の名前がありません。' };
  const text = String(input?.text ?? '').replace(/\r/g, '').split('\n').map((l) => l.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > 500) return { error: '注意点は 500 文字までにしてください。' };
  return { note: { key, name, text } };
}

/**
 * 備考・注意点から、時間指定の締め切り（"HH:MM"）を読む。読めなければ ''。
 * 「10時まで」「9時30分まで」「10時半まで」「11時までに納品」「13:00まで」「納品時間7:30〜11:30」（終わりの時刻）。
 * 「14時まで（土日11時まで）」のように土日だけ違うときは、date（YYYY-MM-DD）が土日ならそちら。
 */
export function deadlineOf(text, date = '') {
  const t = String(text ?? '').normalize('NFKC');
  const hm = (h, m, half) => {
    const hh = Number(h);
    const mm = half ? 30 : Number(m || 0);
    return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 ? `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}` : '';
  };
  const day = isDate(date) ? new Date(`${date}T00:00:00Z`).getUTCDay() : -1;
  if (day === 0 || day === 6) {
    const w = t.match(/土日(?:は|祝)?\s*(\d{1,2})時(?:(\d{1,2})分|(半))?\s*まで/);
    if (w) return hm(w[1], w[2], w[3]);
  }
  const plain = t.replace(/[(（][^)）]*土日[^)）]*[)）]/g, '');
  const range = plain.match(/(\d{1,2}):(\d{2})\s*[〜~～ー\-]\s*(\d{1,2}):(\d{2})/);
  const colon = plain.match(/(\d{1,2}):(\d{2})\s*まで/);
  const kanji = plain.match(/(\d{1,2})時(?:(\d{1,2})分|(半))?\s*まで/);
  const hits = [
    range && { at: range.index, v: hm(range[3], range[4]) },
    colon && { at: colon.index, v: hm(colon[1], colon[2]) },
    kanji && { at: kanji.index, v: hm(kanji[1], kanji[2], kanji[3]) },
  ].filter((x) => x && x.v).sort((a, b) => a.at - b.at);
  return hits[0]?.v ?? '';
}

/** 「35.708461,139.733663」の形の位置にそろえる。読めなければ ''。日本のあたりだけ受け付ける。 */
export function parsePin(text) {
  const m = String(text ?? '').normalize('NFKC').match(/^\s*(-?\d{1,3}\.\d+)\s*[,、]\s*(-?\d{1,3}\.\d+)\s*$/);
  if (!m) return '';
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!(lat >= 20 && lat <= 46 && lng >= 122 && lng <= 154)) return '';
  return `${lat.toFixed(6)},${lng.toFixed(6)}`;
}

/** Google マップのリンク（長い形）から位置を読む。読めなければ ''。 */
export function pinFromMapsUrl(url) {
  let u;
  try { u = new URL(String(url ?? '').trim()); } catch { return ''; }
  if (!/(^|\.)google\.[a-z.]+$/.test(u.hostname)) return '';
  for (const key of ['q', 'query', 'll', 'destination', 'center']) {
    const pin = parsePin(u.searchParams.get(key));
    if (pin) return pin;
  }
  const text = decodeURIComponent(u.pathname + u.hash);
  const exact = text.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  if (exact) return parsePin(`${exact[1]},${exact[2]}`);
  const at = text.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (at) return parsePin(`${at[1]},${at[2]}`);
  const plain = text.match(/\/(-?\d+\.\d+),\s*(-?\d+\.\d+)/);
  return plain ? parsePin(`${plain[1]},${plain[2]}`) : '';
}

/** 共有の短いリンク（goo.gl/maps・maps.app.goo.gl）か。 */
export function isShortMapsUrl(url) {
  try {
    const u = new URL(String(url ?? '').trim());
    return u.protocol === 'https:' && (u.hostname === 'maps.app.goo.gl' || (u.hostname === 'goo.gl' && u.pathname.startsWith('/maps/')));
  } catch { return false; }
}

/** 道案内の行き先：位置を直してあればその位置、無ければ住所。 */
export const goalOf = (s) => s.pin || s.address;

/** 配送先に注意点を付ける。 */
export function attachNotes(stops, notes) {
  const byKey = new Map((notes ?? []).filter((n) => n?.key).map((n) => [n.key, n]));
  return (stops ?? []).map((s) => {
    const n = byKey.get(placeKey(s.name));
    const caution = n?.text ?? '';
    const lockMark = n?.lock === 'あり' || n?.lock === 'なし' ? n.lock : '';
    const base = n && (n.text || n.photos?.length)
      ? { ...s, caution, cautionBy: n.by, cautionAt: n.at, photos: n.photos ?? [] }
      : { ...s, caution: '', photos: [] };
    return { ...base, lock: lockMark ? lockMark === 'あり' : looksLocked(s.note, caution), lockMark, pin: parsePin(n?.pin) };
  });
}

/** 備考・注意点に、鍵を扱う店だと分かる言葉があるか（施錠を確かめる店）。 */
const LOCK_WORDS = /鍵|カギ|かぎ|キーボックス|ｷｰﾎﾞｯｸｽ|キーBOX|key ?box|ALSOK|アルソック|SECOM|セコム|セキュリティ|暗証|ロック/i;
export function looksLocked(...texts) {
  return texts.some((t) => LOCK_WORDS.test(String(t ?? '')));
}

/** 1つの配送先に付けられる写真の数。 */
export const MAX_PHOTOS = 5;

/**
 * 画面から来た写真（data:image/jpeg;base64,...）を確かめる。画面で縮めてから送るので、大きすぎるものは断る。
 * 返り値 {mime, data} か {error}。
 */
export function cleanPhoto(dataUrl) {
  const m = String(dataUrl ?? '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return { error: '写真の形が正しくありません。もう一度選んでください。' };
  if (m[2].length > 2_000_000) return { error: '写真が大きすぎます。' };
  return { mime: m[1], data: m[2] };
}

/* ---------- Google マップ ---------- */

/** 地図で探しやすいよう、〒番号を外す。 */
export const mapAddress = (address) => clean(address).replace(/^〒?\s*\d{3}-?\d{4}\s*/, '');

/** 今いる場所からその配送先までの道案内。 */
export function directionsLink(address) {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(mapAddress(address))}&travelmode=driving`;
}

/**
 * 出発地点から順にまわる道案内。Google マップは経由地の数に限りがあるので、
 * 10 件ずつに分ける（前の区間の最後の配送先から次の区間を始める）。from を '' にすると今いる場所から。
 */
export function routeLinks(addresses, { from = DEPARTURE, size = 10 } = {}) {
  const list = (addresses ?? []).map(mapAddress).filter(Boolean);
  const links = [];
  let origin = mapAddress(from);
  for (let i = 0; i < list.length; i += size) {
    const part = list.slice(i, i + size);
    const destination = part.at(-1);
    const waypoints = part.slice(0, -1);
    // origin が空なら Google マップは今いる場所から案内する
    const params = new URLSearchParams({ api: '1', ...(origin ? { origin } : {}), destination, travelmode: 'driving' });
    if (waypoints.length) params.set('waypoints', waypoints.join('|'));
    links.push({ from: i + 1, to: i + part.length, url: `https://www.google.com/maps/dir/?${params}` });
    origin = destination;
  }
  return links;
}
