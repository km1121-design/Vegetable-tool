/**
 * その日の配送先。
 *
 *   GET  ?date=YYYY-MM-DD                         … その日の配送先・コース・道案内リンク
 *   POST {action:'preview', items}                … 配送リスト PDF の文字から配送先を組み立てて返す（保存しない）
 *   POST {action:'save', date, course, items}     … 読み取って、配る分（✔ があれば ✔ だけ）でその日を置き換える
 *   POST {action:'add', date, course, stop, after} … 急な追加を1件（after 番目の次。空なら最後）
 *   POST {action:'done', date, id, done}          … 完了にする・戻す（時刻はサーバーの日本時間）
 *   （done・doneMany：その日が全部完了になったら日当の「終了」を自動で入れる（ended）。全部完了から戻したら消す（endCleared））
 *   （配送リストは「日付＋コース」ごと。GET は ?course=、POST は body.course で開くコースを選ぶ。返り値の listed はその日にリストのあるコース）
 *   （save：返り値の reordered は、並び順の標準で位置が変わった店の数。pdfOrder: true で標準を当てずに PDF の順番のまま）
 *   GET  ?date=…&course=…&copy=1                 … そのコースにその日のリストが無ければ、前回（同じ曜日を優先）の配送先を入れて返す（filledFrom: {date, count}。前回が無ければ noLast）
 *   GET  ?places=1                               … 急な追加の候補（これまでに入った店。同じ店は1つ・新しい日の住所と備考）
 *   POST {action:'doneMany', date, ids, done}     … まとめて完了にする・戻す（done:false で戻す。最大 50 件。見つからない ID は missing に数を返す）
 *   POST {action:'note', date, name, text}        … 配送先の注意点を書く・直す（空で消す）。次の日以降も同じ配送先に出る
 *   POST {action:'remove', date, ids}            … 配送先を消す（完了済みは消さない。残りは番号を振り直す）
 *   POST {action:'move', date, id, dir | to}     … dir：同じ便の隣と入れ替え（-1 上へ／1 下へ）。to：番号を指定して一度に動かす（その便の中だけ）。その便の順番を「並び順」タブに標準として覚え、次に読み込むときに当てる
 *   POST {action:'pin', date, name, value}       … 道案内の行き先を直す（Google マップのリンク・「緯度,経度」。'' で住所に戻す）
 *   POST {action:'lockMark', date, name, value}   … 鍵の印を手で決める（'あり' / 'なし' / '' で自動）。done・doneMany は locked / lockedIds で施錠確認の時刻も残す
 *   POST {action:'photoAdd', date, name, images}  … 注意点に写真を足す（images: 何枚かまとめて。image 1枚でも可）（data:image/jpeg;base64,…。1つの配送先に MAX_PHOTOS（5）枚まで）
 *   POST {action:'photoDelete', date, name, id}   … 注意点の写真を消す（ドライブのごみ箱へ）
 *
 * 読み取りは src/domain/route.js、その日の組み立ては src/domain/day.js の決まった計算で行う（AI は使わない）。
 * シートには汎用の読み書き（src/storage/sheet.js）だけを頼む。
 */

import { requireUser } from '../src/auth/users.js';
import { runOps, read, upsert, replace } from '../src/storage/sheet.js';
import { STOPS, NOTES, ORDERS, PAYS, COURSE_TAB, stopFromRow, stopToRow, noteFromRow, orderFromRow, cleanCount } from '../src/domain/tables.js';
import { mergeLoaded, mergeRun, insertStop, removeStops, moveStopTo, placeBook, newStopId, applySavedOrder, orderKey, standardNotes, applyStandard, combineNote, lastCourseList, isCopied } from '../src/domain/day.js';
import { failBody } from '../src/apiError.js';
import {
  DEPARTURE, DEPARTURE_NAME, courseBook, isDate, jstNow,
  parseListItems, cleanRows, pickStops, cleanStop, cleanNote, attachNotes, directionsLink, routeLinks,
  parsePin, pinFromMapsUrl, isShortMapsUrl, goalOf, deadlineOf,
  placeKey, cleanPhoto, MAX_PHOTOS,
} from '../src/domain/route.js';

const MAX_ITEMS = 20000;

const fail = (response, status, error) => response.status(status).json({ code: status === 400 ? 'invalid' : 'server', error });

function withLinks(date, stops, notes) {
  // deadline：備考・注意点の時間指定（"HH:MM"。無ければ ''）。遅れる連絡に使う
  const list = attachNotes(stops, notes).map((s, i) => ({ ...s, no: i + 1, mapUrl: directionsLink(goalOf(s)), deadline: deadlineOf(`${s.note}\n${s.caution ?? ''}`, date) }));
  const left = list.filter((s) => !s.doneAt);
  return {
    date,
    departure: DEPARTURE,
    // 1つの配送先に付けられる写真の枚数（画面の「あと○枚」に使う）
    maxPhotos: MAX_PHOTOS,
    departureName: DEPARTURE_NAME,
    // 1便が終わって出発地点へ戻るときの道案内（今いる場所から）
    homeUrl: directionsLink(DEPARTURE),
    stops: list,
    // 出発地点から順にまわる道案内
    routes: routeLinks(list.map(goalOf)),
    // 途中からは、今いる場所から残りの配送先を順にまわる道案内
    restRoutes: left.length && left.length < list.length ? routeLinks(left.map(goalOf), { from: '' }) : [],
    // ルート一括：まだ完了していない配送先を、便ごとに今いる場所から順にまわる道案内（10 件ずつ。番号は配送先の番号）
    runRoutes: [...new Set(left.map((s) => s.run ?? ''))].map((run) => {
      const items = left.filter((s) => (s.run ?? '') === run);
      return { run, count: items.length, links: routeLinks(items.map(goalOf), { from: '' }).map((r) => ({ fromNo: items[r.from - 1].no, toNo: items[r.to - 1].no, count: r.to - r.from + 1, url: r.url })) };
    }),
  };
}

const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;

/**
 * 終了の自動記録（終了ボタンの代わり）。
 * その日の配送先が全部完了になったら、最後に完了にした人の日当に「終了」の時刻を入れる（出発を押していなくても行を作る）。
 * 全部完了の状態から完了を戻したら、その人の「終了」を消す。
 */
async function syncEnd(user, date, day, { done, ids }) {
  const stops = day.stops;
  if (!stops.length) return {};
  const now = jstNow();
  const id = `${date}|${user.name}`;
  const mine = String(stops.filter((s) => s.doneAt && s.doneBy === user.name).length);
  if (done && stops.every((s) => s.doneAt)) {
    await runOps(user.code, [upsert(PAYS, [{
      日当ID: id, 日付: date, 名前: user.name, コース: day.course, 予定件数: String(stops.length), 完了件数: mine,
      終了: now.time, 更新日時: `${now.date} ${now.time}`,
    }])]);
    return { ended: now.time };
  }
  if (!done && stops.every((s) => s.doneAt || ids.has(s.id))) {
    await runOps(user.code, [upsert(PAYS, [{ 日当ID: id, 完了件数: mine, 終了: '', 更新日時: `${now.date} ${now.time}` }], { onlyExisting: true })]);
    return { endCleared: true };
  }
  return {};
}

/** 「緯度,経度」・Google マップのリンク・共有の短いリンク（行き先を3回までたどる）から位置を読む。 */
async function resolvePin(value) {
  const direct = parsePin(value) || pinFromMapsUrl(value);
  if (direct) return direct;
  let url = value;
  for (let hop = 0; hop < 3 && isShortMapsUrl(url); hop += 1) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
      const next = res.headers.get('location');
      if (!next) return '';
      url = new URL(next, url).toString();
    } catch {
      return '';
    }
    const pin = pinFromMapsUrl(url);
    if (pin) return pin;
  }
  return '';
}

/** その日の配送先と注意点を読む op（書き込みの後ろに付けて、1回の呼び出しで最新を返す）。 */
const dayReads = (date) => [read(STOPS, { 日付: date }), read(NOTES), read(COURSE_TAB)];

/**
 * 同じ日に別のコースを並行して走れるよう、配送リストは「日付＋コース」ごと。
 * courseOf：行のコース（古い行で空なら曜日のコース）。
 */
const courseOf = (s, date, book) => s.course || book.forDate(date);

/** その日に配送リストがあるコース（コースの一覧の順。一覧から外したコースのリストも後ろに出す）。 */
function listedCourses(all, date, book) {
  const have = [...new Set(all.map((s) => courseOf(s, date, book)))];
  return [...book.names.filter((c) => have.includes(c)), ...have.filter((c) => !book.has(c))];
}

/** 開くコース：指定があればそれ。無ければ曜日のコース（その日にリストが無く、ほかのコースにだけあるならそのコース）。 */
/** 画面が押した時刻（HH:MM）。今日の、今から3時間前までなら使い、それ以外は今の時刻。 */
function pressedTime(at, date) {
  const now = jstNow();
  const m = /^(\d{2}):(\d{2})$/.exec(String(at ?? ''));
  if (!m || date !== now.date) return now.time;
  const toMin = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  const diff = toMin(now.time) - (Number(m[1]) * 60 + Number(m[2]));
  return diff >= 0 && diff <= 180 && Number(m[1]) < 24 && Number(m[2]) < 60 ? String(at) : now.time;
}

function pickCourse(all, want, date, book) {
  const listed = listedCourses(all, date, book);
  if (book.has(want) || listed.includes(want)) return want;
  const def = book.forDate(date);
  return !listed.length || listed.includes(def) ? def : listed[0];
}

const sortStops = (list) => list.sort((a, b) => a.order - b.order);

/** runOps の結果の最後の2つ（配送・注意点）から、画面に返す形（そのコースの分）を作る。 */
function dayFrom(date, results, want) {
  const [stops, notes, courseRows] = results.slice(-3);
  const book = courseBook(courseRows.rows);
  const all = stops.rows.map(stopFromRow);
  const course = pickCourse(all, want, date, book);
  const list = sortStops(all.filter((s) => courseOf(s, date, book) === course));
  const listed = listedCourses(all, date, book);
  return {
    ...withLinks(date, list, notes.rows.map(noteFromRow).filter((n) => n.text || n.photos.length || n.lock || n.pin)),
    course,
    // 画面のコースの選び方（シートの「コース」タブの順。一覧に無いがその日にリストのあるコースも）
    courses: [...book.names, ...listed.filter((c) => !book.has(c))],
    // その日に配送先のあるコース
    listed,
    // そのうち、その日の配送リストを読み込んだコース（前回の写し・急な追加だけのコースは入らない）
    imported: listedCourses(all.filter((s) => !s.added && !isCopied(s)), date, book),
  };
}

/** 書き込んだ配送先（ID）のコース。見つからなければ want。 */
function courseOfIds(results, ids, want, date) {
  const book = courseBook(results.at(-1).rows);
  const all = results.at(-3).rows.map(stopFromRow);
  const hit = all.find((s) => ids.has(s.id));
  return hit ? courseOf(hit, date, book) : want;
}

async function readDay(code, date, want) {
  const results = await runOps(code, dayReads(date));
  const book = courseBook(results[2].rows);
  const all = results[0].rows.map(stopFromRow);
  const course = pickCourse(all, want, date, book);
  return { results, all, book, course, stops: sortStops(all.filter((s) => courseOf(s, date, book) === course)) };
}

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  // シートの読み書きのたびにシート側がコードを確かめるので、ここでは聞かない（シートの呼び出しを1回減らす）
  const user = await requireUser(request, response, { verify: false });
  if (!user) return;

  try {
    if (request.method === 'GET' && request.query?.places) {
      // 急な追加の候補（これまでに入った店の名前・住所・備考）
      const [all] = await runOps(user.code, [read(STOPS)]);
      return response.status(200).json({ places: placeBook(all.rows.map(stopFromRow), placeKey) });
    }
    if (request.method === 'GET') {
      const date = request.query?.date || jstNow().date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      // コースの指定が無ければ、その日に自分が出発を押したコース（日当）を開く
      // 日当の記録は自分の分をまとめて読む（その日の分＝出発を押したコース。過去の分＝このアカウントがいつも走るコース）
      const [pay, ...results] = await runOps(user.code, [read(PAYS, { 名前: user.name }), ...dayReads(date)]);
      const mine = String(pay.rows.find((r) => r['日当ID'] === `${date}|${user.name}`)?.['コース'] ?? '');
      // それも無ければ、この端末で最後に選んだコース（prefer）にその日のリストがあれば、そちらを開く（画面からの2回目の呼び出しを省く）
      const prefer = String(request.query?.prefer ?? '');
      const listedHas = (c) => c && results[0].rows.some((r) => r['コース'] === c);
      // どちらにもリストが無いときは、自分が出発を押したコース、なければこの端末で最後に選んだコース（いつものコース）を開く。
      // 曜日の決まりより、その日にほかのコースのリストがあることより優先（ほかの人が先に別のコースを読み込んでいても、自分のコースが開く）
      const book = courseBook(results[2].rows);
      const known = (c) => (book.has(c) ? c : '');
      // この端末が覚えていないとき（新しい端末・ログインし直したあと）は、このアカウントが前に走ったコース。
      // 同じ曜日に走った分があれば、いちばん新しいその日のコース。無ければ、いちばん新しい日のコース
      const weekday = (d) => new Date(`${d}T00:00:00Z`).getUTCDay();
      const ran = pay.rows.filter((r) => isDate(r['日付']) && r['日付'] < date && book.has(r['コース'])).sort((a, b) => (a['日付'] < b['日付'] ? 1 : -1));
      const before = String((ran.find((r) => weekday(r['日付']) === weekday(date)) ?? ran[0])?.['コース'] ?? '');
      const usual = known(mine) || known(prefer) || before;
      // chosen=1：この端末で、この配送日を見ているときに自分で選んだコース。出発を押したコースより先に開く
      // （出発のあとでコースを選び直したのに、開き直すと出発のコースに戻る、を防ぐ）
      const chosen = request.query?.chosen === '1' ? known(prefer) : '';
      const want = request.query?.course || chosen || (listedHas(mine) ? mine : listedHas(prefer) ? prefer : usual);
      const opened = dayFrom(date, results, want);
      // 前回の配送先を入れる（copy=1）：画面のボタンを押したときだけ。自動では入れない（当日のリストを読み込めたか分からなくなるため）。
      // 今日から先の、まだ何も入っていないコースにだけ入れる。前の画面が送る fill=1 は見ない
      const mayCopy = request.query?.copy === '1' && request.query?.course === opened.course
        && !opened.stops.length && book.has(opened.course) && date >= jstNow().date;
      if (!mayCopy) return response.status(200).json(opened);
      const [ever] = await runOps(user.code, [read(STOPS)]);
      const last = lastCourseList(ever.rows.map(stopFromRow), date, opened.course, (s) => courseOf(s, s.date, book));
      if (!last?.stops.length) return response.status(200).json({ ...opened, noLast: true });
      // ID は「日付＋コース＋番号」で決める（2台が同時に開いても同じ行になる）。完了の列は渡さない（先に付いた完了を消さない）
      const tag = `f${date.replaceAll('-', '')}${[...opened.course].reduce((h, ch) => (h * 31 + ch.codePointAt(0)) >>> 0, 7).toString(36)}`;
      const rows = last.stops.map((s, i) => {
        const { 完了時刻, 完了者, 施錠確認, 個数, 積み込み, ...row } = stopToRow({ ...s, id: `${tag}_${i + 1}`, course: opened.course, order: i + 1, added: false }, date);
        return row;
      });
      const filled = await runOps(user.code, [upsert(STOPS, rows), ...dayReads(date)]);
      return response.status(200).json({ ...dayFrom(date, filled, opened.course), filledFrom: { date: last.date, count: rows.length } });
    }
    if (request.method !== 'POST') return fail(response, 405, 'GET か POST で呼び出してください。');

    const body = request.body ?? {};
    const action = body.action;

    if (action === 'preview' || action === 'save') {
      // items：PDF から取り出した文字。rows：写真から読み取った行（/api/ocr）。どちらか
      let parsed;
      if (Array.isArray(body.rows)) {
        parsed = cleanRows(body.rows);
        if (!parsed.stops.length) return fail(response, 400, '配送先がありません。写真を撮り直してください。');
      } else {
        if (!Array.isArray(body.items) || !body.items.length) return fail(response, 400, 'PDF から文字を読み取れませんでした。文字の入った PDF か確かめてください。写真なら、配送リストの写真を選んでください。');
        if (body.items.length > MAX_ITEMS) return fail(response, 400, 'PDF が大きすぎます。');
        parsed = parseListItems(body.items);
      }
      if (parsed.error) return fail(response, 400, parsed.error);
      // 1便・2便が別々のリストのとき：run（'1便' など）を指定すると、その便の分として取り込む（ほかの便はそのまま）
      const run = /^\d{1,2}便$/.test(String(body.run ?? '').normalize('NFKC')) ? String(body.run).normalize('NFKC') : '';
      const chosen = pickStops(parsed.stops).map((s) => (run ? { ...s, run } : s));
      if (action === 'preview') {
        if (!isDate(body.date)) return response.status(200).json({ total: parsed.stops.length, checked: parsed.checked, stops: chosen });
        // 取り違えの確かめ：同じ PDF がその日のほかのコースにもう入っていないか、選んだコースに別のリストが入っていないか
        const [stopsNow, notesNow, coursesNow, everStops] = await runOps(user.code, [...dayReads(body.date), read(STOPS)]);
        // 備考の無い店などには、標準の備考を入れて見せる
        const { stops: picked, filled: pastNotes } = applyStandard(chosen, standardNotes(everStops.rows.map(stopFromRow), notesNow.rows.map(noteFromRow), placeKey), placeKey);
        const result = { total: parsed.stops.length, checked: parsed.checked, stops: picked, pastNotes };
        const book = courseBook(coursesNow.rows);
        const course = book.has(body.course) ? body.course : book.forDate(body.date);
        const keys = new Set(picked.map((x) => placeKey(x.name)));
        const byCourse = new Map();
        for (const st of stopsNow.rows.map(stopFromRow)) {
          const c = courseOf(st, body.date, book);
          if (!byCourse.has(c)) byCourse.set(c, []);
          byCourse.get(c).push(st);
        }
        const overlap = (list) => list.filter((st) => keys.has(placeKey(st.name))).length;
        const others = [...byCourse].filter(([c]) => c !== course)
          .map(([c, list]) => ({ course: c, count: list.length, same: overlap(list) }))
          .filter((o) => o.same && o.same >= Math.min(keys.size, o.count) / 2);
        // 前回の写し（まだ完了の無いもの）は、置き換えてよいので知らせない
        const cur = (byCourse.get(course) ?? []).filter((st) => (!run || (st.run ?? '') === run) && !(isCopied(st) && !st.doneAt));
        const doneBy = [...new Set(cur.map((st) => st.doneBy).filter(Boolean))];
        return response.status(200).json({
          ...result,
          course,
          run,
          // 同じ店が半分以上入っている、ほかのコースのリスト
          others,
          // 選んだコースにすでに入っているリスト（same: 同じ店の数、doneBy: 完了にした人）
          current: cur.length ? { count: cur.length, same: overlap(cur), done: cur.filter((st) => st.doneAt).length, doneBy } : null,
        });
      }
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const [stopsNow, notesNow, coursesNow, ordersNow, everStops] = await runOps(user.code, [...dayReads(date), read(ORDERS), read(STOPS)]);
      // 備考の無い店などには標準の備考を入れ、今回の備考で標準を新しくする
      const notes = new Map(notesNow.rows.map(noteFromRow).map((n) => [n.key, n]));
      const { stops: picked, filled: pastNotes, next: standard } = applyStandard(chosen, standardNotes(everStops.rows.map(stopFromRow), [...notes.values()], placeKey), placeKey);
      const noteRows = [...standard].filter(([key, n]) => notes.get(key)?.standard !== n.note)
        .map(([key, n]) => ({ 配送先キー: key, 標準の備考: n.note, ...(notes.has(key) ? {} : { 会社名: n.name }) }));
      const book = courseBook(coursesNow.rows);
      const course = book.has(body.course) ? body.course : book.forDate(date);
      // 入れ替えるのは、その日のこのコースの分だけ（ほかのコースのリストはそのまま）
      const old = sortStops(stopsNow.rows.map(stopFromRow).filter((s) => courseOf(s, date, book) === course));
      // 便ごとの並び順の標準（入れ替えた順番）があれば当てる。pdfOrder: true のときは当てずに PDF の順番のまま
      const ordered = body.pdfOrder === true ? picked : applySavedOrder(picked, ordersNow.rows.map(orderFromRow), course, placeKey);
      // 標準で位置が変わった店の数（画面で知らせて、PDF の順番に戻せるようにする）
      const reordered = ordered.filter((s, i) => s !== picked[i]).length;
      const next = run ? mergeRun(old, ordered, run, { course }) : mergeLoaded(old, ordered, { course });
      const results = await runOps(user.code, [replace(STOPS, { 日付: date, コース: course }, next.map((s) => stopToRow(s, date))), ...(noteRows.length ? [upsert(NOTES, noteRows)] : []), ...dayReads(date)]);
      return response.status(200).json({ ...dayFrom(date, results, course), reordered, pastNotes, run });
    }

    if (action === 'add') {
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const { stop, error } = cleanStop(body.stop);
      if (error) return fail(response, 400, error);
      // at：何番目に入れるか（1 なら先頭）。after：何番の次か（前の画面の書き方）。全角の数字も受け付ける
      const num = (v) => (v === '' || v === null || v === undefined ? '' : Number(String(v).normalize('NFKC').trim()));
      const after = num(body.after);
      const at = num(body.at);
      if ((after !== '' && (!Number.isInteger(after) || after < 0)) || (at !== '' && (!Number.isInteger(at) || at < 1))) return fail(response, 400, '入れる位置は数字で入れてください。');
      const id = ID_RE.test(String(body.stop?.id ?? '')) ? String(body.stop.id) : newStopId();
      const read1 = await readDay(user.code, date, body.course);
      const { course } = read1;
      // 備考を書かずに足した店には、標準の備考を入れる
      const known = read1.results[1].rows.map(noteFromRow).find((n) => n.key === placeKey(stop.name));
      const next = insertStop(read1.stops, { ...stop, note: combineNote(known?.standard, stop.note), id }, { after, at, course });
      if (!next) return response.status(200).json(dayFrom(date, read1.results, course));
      const rows = next.map((s) => stopToRow({ ...s, course }, date));
      const results = await runOps(user.code, [replace(STOPS, { 日付: date, コース: course }, rows), ...dayReads(date)]);
      return response.status(200).json(dayFrom(date, results, course));
    }

    if (action === 'done') {
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const id = String(body.id ?? '');
      if (!ID_RE.test(id)) return fail(response, 400, '配送先の指定が正しくありません。');
      const done = body.done !== false;
      const time = jstNow().time;
      // 鍵のある店は、画面で「施錠した」にチェックしてから完了にする。その時刻を残す（取り消したら消す）
      const row = { 配送ID: id, 完了時刻: done ? time : '', 完了者: done ? user.name : '', 施錠確認: done && body.locked === true ? time : '' };
      const results = await runOps(user.code, [upsert(STOPS, [row], { where: { 日付: date }, onlyExisting: true }), ...dayReads(date)]);
      if (!results[0].updated) return fail(response, 404, 'その配送先が見つかりません。画面を読み込み直してください。');
      const data = dayFrom(date, results, courseOfIds(results, new Set([id]), body.course, date));
      return response.status(200).json({ ...data, ...(await syncEnd(user, date, data, { done, ids: new Set([id]) })) });
    }

    if (action === 'doneMany') {
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String))];
      if (!ids.length || ids.length > 50 || !ids.every((id) => ID_RE.test(id))) return fail(response, 400, '配送先の選び方が正しくありません。');
      const done = body.done !== false;
      // 電波が無くて後から届いたとき（画面の送り待ち）は、押した時刻を使う（その日の、3時間前までのものだけ）
      const time = pressedTime(body.at, date);
      const lockedIds = new Set((Array.isArray(body.lockedIds) ? body.lockedIds : []).map(String));
      const rows = ids.map((id) => ({ 配送ID: id, 完了時刻: done ? time : '', 完了者: done ? user.name : '', 施錠確認: done && lockedIds.has(id) ? time : '' }));
      const results = await runOps(user.code, [upsert(STOPS, rows, { where: { 日付: date }, onlyExisting: true }), ...dayReads(date)]);
      if (!results[0].updated) return fail(response, 404, '選んだ配送先が見つかりません。画面を読み込み直してください。');
      const data = dayFrom(date, results, courseOfIds(results, new Set(ids), body.course, date));
      return response.status(200).json({ ...data, missing: ids.length - results[0].updated, ...(await syncEnd(user, date, data, { done, ids: new Set(ids) })) });
    }

    if (action === 'load') {
      // 積み込みのチェックと納品の個数（積み込むときに付ける）。items: [{ id, loaded, count }]。個数が空なら 1
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length || items.length > 200 || !items.every((x) => ID_RE.test(String(x?.id ?? '')))) return fail(response, 400, '配送先の選び方が正しくありません。');
      const now = jstNow().time;
      const seen = new Set();
      const rows = [];
      for (const x of items) {
        if (seen.has(String(x.id))) continue;
        seen.add(String(x.id));
        const count = cleanCount(x.count);
        // loadAt：もう付いている時刻があれば残す（個数だけ直したときに、積み込んだ時刻を変えない）
        const kept = /^\d{2}:\d{2}$/.test(String(x.loadAt ?? '')) ? String(x.loadAt) : now;
        rows.push({ 配送ID: String(x.id), 個数: count > 1 ? String(count) : '', 積み込み: x.loaded ? kept : '' });
      }
      const results = await runOps(user.code, [upsert(STOPS, rows, { where: { 日付: date }, onlyExisting: true }), ...dayReads(date)]);
      if (!results[0].updated) return fail(response, 404, '選んだ配送先が見つかりません。画面を読み込み直してください。');
      return response.status(200).json({ ...dayFrom(date, results, courseOfIds(results, seen, body.course, date)), missing: rows.length - results[0].updated });
    }

    if (action === 'note') {
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const { note, error } = cleanNote(body);
      if (error) return fail(response, 400, error);
      const now = jstNow();
      const row = { 配送先キー: note.key, 会社名: note.name, 注意点: note.text, 更新者: note.text ? user.name : '', 更新日時: note.text ? `${now.date} ${now.time}` : '' };
      const results = await runOps(user.code, [upsert(NOTES, [row]), ...dayReads(date)]);
      return response.status(200).json(dayFrom(date, results, body.course));
    }

    if (action === 'remove') {
      // 配送先を消す（急にコースが変わったときなど）。1件でもまとめてでも。完了済みは消さない
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String))];
      if (!ids.length || ids.length > 100 || !ids.every((id) => ID_RE.test(id))) return fail(response, 400, '消す配送先の選び方が正しくありません。');
      const { all, book } = await readDay(user.code, date);
      const target = all.find((s) => ids.includes(s.id));
      if (!target) return fail(response, 404, 'その配送先が見つかりません。画面を読み込み直してください。');
      const course = courseOf(target, date, book);
      const { next, removed, done } = removeStops(all.filter((s) => courseOf(s, date, book) === course), ids);
      if (!removed) return fail(response, 400, done ? '完了にした配送先は消せません。先に完了を戻してください。' : 'その配送先が見つかりません。画面を読み込み直してください。');
      const rows = next.map((s) => stopToRow({ ...s, course }, date));
      const results = await runOps(user.code, [replace(STOPS, { 日付: date, コース: course }, rows), ...dayReads(date)]);
      const data = dayFrom(date, results, course);
      // 残りが全部完了なら、終了も記録する
      return response.status(200).json({ ...data, removed, skippedDone: done, ...(await syncEnd(user, date, data, { done: true, ids: new Set() })) });
    }

    if (action === 'move') {
      // 同じ便の隣の店と入れ替える（dir: -1 で上へ、1 で下へ）。入れ替えた便の順番を、そのコース・便の標準として覚える
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const id = String(body.id ?? '');
      if (!ID_RE.test(id)) return fail(response, 400, '配送先の指定が正しくありません。');
      const dir = body.dir === -1 ? -1 : body.dir === 1 ? 1 : 0;
      const to = body.to === undefined || body.to === '' ? null : Number(String(body.to).normalize('NFKC').trim());
      if (!dir && !(Number.isInteger(to) && to >= 1)) return fail(response, 400, '動かす先の指定が正しくありません。');
      const { all, book } = await readDay(user.code, date);
      const target = all.find((s) => s.id === id);
      if (!target) return fail(response, 404, 'その配送先が見つかりません。画面を読み込み直してください。');
      const stops = sortStops(all.filter((s) => courseOf(s, date, book) === courseOf(target, date, book)));
      const i = stops.findIndex((s) => s.id === id);
      if (to !== null) {
        // 番号を指定して一度に動かす（その便の中だけ）。動いた分だけ書き、その便の順番を標準として覚える
        const moved = moveStopTo(stops, id, to);
        const course = courseOf(target, date, book);
        const me = moved.list.find((s) => s.id === id);
        const runList = moved.list.filter((s) => (s.run ?? '') === (me.run ?? ''));
        const now = jstNow();
        const results = await runOps(user.code, [
          ...(moved.changed.length ? [upsert(STOPS, moved.changed.map((s) => ({ 配送ID: s.id, 順番: String(s.order) })), { where: { 日付: date }, onlyExisting: true })] : []),
          upsert(ORDERS, [{ 並びキー: orderKey(course, me.run), コース: course, 便: me.run ?? '', 順番: runList.map((s) => placeKey(s.name)).join('\n'), 更新者: user.name, 更新日時: `${now.date} ${now.time}` }]),
          ...dayReads(date),
        ]);
        return response.status(200).json({ ...dayFrom(date, results, course), savedOrder: `${course}${me.run ? `の${me.run}` : ''}`, movedTo: moved.at });
      }
      const j = i + dir;
      const me = stops[i];
      if (j < 0 || j >= stops.length || (stops[j].run ?? '') !== (me.run ?? '')) {
        return fail(response, 400, me.run ? `${me.run}の中では、これ以上動かせません。` : 'これ以上動かせません。');
      }
      const other = stops[j];
      [stops[i], stops[j]] = [other, me];
      const course = courseOf(me, date, book);
      const runList = stops.filter((s) => (s.run ?? '') === (me.run ?? ''));
      const now = jstNow();
      const results = await runOps(user.code, [
        upsert(STOPS, [{ 配送ID: me.id, 順番: String(other.order) }, { 配送ID: other.id, 順番: String(me.order) }], { where: { 日付: date }, onlyExisting: true }),
        upsert(ORDERS, [{ 並びキー: orderKey(course, me.run), コース: course, 便: me.run ?? '', 順番: runList.map((s) => placeKey(s.name)).join('\n'), 更新者: user.name, 更新日時: `${now.date} ${now.time}` }]),
        ...dayReads(date),
      ]);
      return response.status(200).json({ ...dayFrom(date, results, course), savedOrder: `${course}${me.run ? `の${me.run}` : ''}` });
    }

    if (action === 'lockMark') {
      // 鍵の印を手で決める：'あり' / 'なし' / ''（自動に戻す）。次の日以降も同じ配送先に効く
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const name = String(body.name ?? '').trim().slice(0, 100);
      const key = placeKey(name);
      if (!key) return fail(response, 400, '配送先の名前がありません。');
      const value = ['あり', 'なし', ''].includes(body.value) ? body.value : null;
      if (value === null) return fail(response, 400, '鍵の印の指定が正しくありません。');
      const [found] = await runOps(user.code, [read(NOTES, { 配送先キー: key })]);
      const row = { 配送先キー: key, 鍵: value, ...(found.rows[0] ? {} : { 会社名: name }) };
      const results = await runOps(user.code, [upsert(NOTES, [row]), ...dayReads(date)]);
      return response.status(200).json(dayFrom(date, results, body.course));
    }

    if (action === 'pin') {
      // 道案内の行き先を直す：Google マップのリンク（短い共有リンクも）か「緯度,経度」。'' で住所に戻す。次の日以降も効く
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const name = String(body.name ?? '').trim().slice(0, 100);
      const key = placeKey(name);
      if (!key) return fail(response, 400, '配送先の名前がありません。');
      const value = String(body.value ?? '').trim().slice(0, 2000);
      const pin = value ? await resolvePin(value) : '';
      if (value && !pin) return fail(response, 400, 'その場所を読み取れませんでした。Google マップで場所を長押しして出る「共有」のリンクか、「35.708461,139.733663」の形で入れてください。');
      const [found] = await runOps(user.code, [read(NOTES, { 配送先キー: key })]);
      const row = { 配送先キー: key, 位置: pin, ...(found.rows[0] ? {} : { 会社名: name }) };
      const results = await runOps(user.code, [upsert(NOTES, [row]), ...dayReads(date)]);
      return response.status(200).json(dayFrom(date, results, body.course));
    }

    if (action === 'photoAdd' || action === 'photoDelete') {
      const date = body.date;
      if (!isDate(date)) return fail(response, 400, '日付が正しくありません。');
      const name = String(body.name ?? '').trim().slice(0, 100);
      const key = placeKey(name);
      if (!key) return fail(response, 400, '配送先の名前がありません。');
      const now = jstNow();
      const stamp = { 更新者: user.name, 更新日時: `${now.date} ${now.time}` };
      if (action === 'photoAdd') {
        // 何枚かまとめて1回で送れる（images）。シートとの往復は「今の注意点を読む＋ドライブに置く」と「注意点に書く＋画面を返す」の2回
        const images = Array.isArray(body.images) ? body.images : [body.image];
        if (!images.length || images.length > MAX_PHOTOS) return fail(response, 400, `写真は1つの配送先に${MAX_PHOTOS}枚までです。`);
        const cleaned = images.map(cleanPhoto);
        const bad = cleaned.find((x) => x.error);
        if (bad) return fail(response, 400, bad.error);
        const [found, ...puts] = await runOps(user.code, [
          read(NOTES, { 配送先キー: key }),
          ...cleaned.map((x) => ({ op: 'filePut', mime: x.mime, data: x.data, name: `${now.date} ${name}` })),
        ]);
        const current = found.rows[0] ? noteFromRow(found.rows[0]) : null;
        const photos = current?.photos ?? [];
        const room = Math.max(0, MAX_PHOTOS - photos.length);
        const keep = puts.slice(0, room).map((x) => x.id);
        // 上限を超えた分は、置いたファイルをすぐごみ箱へ
        const drop = puts.slice(room).map((x) => ({ op: 'fileDelete', id: x.id }));
        if (!keep.length) {
          await runOps(user.code, drop);
          return fail(response, 400, `写真は1つの配送先に${MAX_PHOTOS}枚までです。いらない写真を消してから足してください。`);
        }
        const row = { 配送先キー: key, 会社名: current?.name || name, 写真: [...photos, ...keep].join(','), ...(current?.text ? {} : stamp) };
        const results = await runOps(user.code, [...drop, upsert(NOTES, [row]), ...dayReads(date)]);
        return response.status(200).json({ ...dayFrom(date, results, body.course), added: keep.length, skipped: drop.length });
      }
      const [found] = await runOps(user.code, [read(NOTES, { 配送先キー: key })]);
      const current = found.rows[0] ? noteFromRow(found.rows[0]) : null;
      const photos = current?.photos ?? [];
      const id = String(body.id ?? '');
      if (!photos.includes(id)) return fail(response, 404, 'その写真が見つかりません。画面を読み込み直してください。');
      const row = { 配送先キー: key, 写真: photos.filter((p) => p !== id).join(',') };
      const results = await runOps(user.code, [{ op: 'fileDelete', id }, upsert(NOTES, [row]), ...dayReads(date)]);
      return response.status(200).json(dayFrom(date, results, body.course));
    }

    return fail(response, 400, '操作の指定が正しくありません。');
  } catch (error) {
    console.error('[day]', error);
    const failed = failBody(error, '処理に失敗しました。');
    return response.status(failed.status).json(failed.body);
  }
}
