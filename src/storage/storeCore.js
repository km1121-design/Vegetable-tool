/**
 * 保存先のデータベース（Cloudflare の Durable Object）の中身。
 *
 * 役目
 *   - 保存先の切り替え：'sheet'（これまでどおりシートに直接）／'db'（データベースが正。シートへは裏で写す）
 *   - 'db' のとき：op（read / upsert / replace）をデータベースで実行する（決まりは tableStore.js＝シートと同じ）
 *   - 書き込みは順番どおりにシートへ写す（失敗したら間を空けて送り直す）。シートはこれまでどおり見られる
 *   - 利用コードの確かめ：シートの「利用者」タブが正。確かめた結果を少しの間だけ控える（コードそのものは持たずハッシュで）
 *   - 「コース」タブは人がシートで直すので、シートが正。データベースには写しを持ち、数分ごとに読み直す
 *
 * 切り替えは管理者だけ（シートで管理者かを確かめる）。'db' にするときはシートの全部を読み込み、
 * 'sheet' に戻すときは、写し残しが無いことを確かめてから戻す。
 */

import { callAppsScript, scriptFailure } from './appsScript.js';
import { SCHEMA, runTableOp, importTab, countRows } from './tableStore.js';
import { STOPS, PAYS, NOTES, ORDERS, COURSE_TAB } from '../domain/tables.js';

/** データベースが正のタブ（アプリが書く）。 */
export const DATA_TABS = [STOPS.tab, PAYS.tab, NOTES.tab, ORDERS.tab];
/** シートが正のタブ（人がシートで直す。データベースには写しだけ）。 */
export const SHEET_TABS = [COURSE_TAB.tab];

const busy = () => ({ status: 503, code: 'busy', message: '保存先を切り替えています。少し待ってから、もう一度お試しください。' });
const asText = (error) => `${error?.code ?? ''} ${error?.message ?? error} ${error?.detail ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, 200);

async function sha256(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`enishi:${value}`));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class StoreCore {
  /**
   * sql(query, ...params) … 行の配列を返す（同期）
   * tx(fn)               … fn を1つのまとまりとして実行する（途中で失敗したら全部取り消す。同期）
   * schedule(ms)         … ms ミリ秒後に flush() を呼んでもらう
   * background(promise)  … 返事のあとも続ける仕事
   */
  constructor({ sql, tx, schedule, background, now = Date.now, userFreshMs = 5 * 60e3, userKeepMs = 12 * 3600e3, sheetTabFreshMs = 5 * 60e3, strictUsers = false }) {
    Object.assign(this, { sql, tx, schedule, background, now, userFreshMs, userKeepMs, sheetTabFreshMs, strictUsers });
    for (const q of SCHEMA) sql(q);
    this.flushing = null;
  }

  meta(key) { return this.sql('SELECT v FROM meta WHERE k = ?', key)[0]?.v ?? ''; }
  setMeta(key, value) { this.sql('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', key, String(value)); }
  mode() {
    const mode = this.meta('mode') || 'sheet';
    // 切り替えの途中で止まったまま（2分以上）なら、切り替える前の保存先に戻す
    if (mode === 'switching' && this.now() - Number(this.meta('switchAt') || 0) > 120e3) {
      const before = this.meta('switchFrom') === 'db' ? 'db' : 'sheet';
      this.setMeta('mode', before);
      return before;
    }
    return mode;
  }

  async handle(body) {
    if (body?.action === 'run') return this.run(body);
    if (body?.action === 'status') return this.status();
    if (body?.action === 'admin') return this.admin(body);
    throw scriptFailure('action');
  }

  /* ---------- 利用コード ---------- */

  async verifyUser(code, hash) {
    try {
      const data = await callAppsScript({ action: 'login', code });
      if (!data?.user) throw scriptFailure('user');
      const user = { name: String(data.user), admin: data.admin === true };
      this.sql('INSERT INTO users (h, name, admin, at) VALUES (?, ?, ?, ?) ON CONFLICT (h) DO UPDATE SET name = excluded.name, admin = excluded.admin, at = excluded.at',
        hash, user.name, user.admin ? 1 : 0, this.now());
      return user;
    } catch (error) {
      // 止めたコード：控えを消す（次からは通さない）
      if (error?.code === 'unauthorized') this.sql('DELETE FROM users WHERE h = ?', hash);
      throw error;
    }
  }

  /**
   * コード → {name, admin}。確かめてから userFreshMs の間は控えを使う。
   * それより古い控えは、使いながら裏で確かめ直す（シートで止めたコードは、数分のうちに使えなくなる）。
   * シートに届かないときも、userKeepMs の間は控えで動かす（Google が止まっていても配送を止めない）。
   */
  async user(code) {
    if (!code) throw scriptFailure('user');
    const hash = await sha256(code);
    if (this.strictUsers) return this.verifyUser(code, hash);
    const [row] = this.sql('SELECT name, admin, at FROM users WHERE h = ?', hash);
    const age = row ? this.now() - Number(row.at) : Infinity;
    if (row && age < this.userKeepMs) {
      if (age >= this.userFreshMs) this.background(this.verifyUser(code, hash).catch(() => {}));
      return { name: row.name, admin: Number(row.admin) === 1 };
    }
    return this.verifyUser(code, hash);
  }

  /* ---------- 読み書き ---------- */

  async run({ code, ops }) {
    const mode = this.mode();
    if (mode === 'sheet') return { mode };
    if (mode !== 'db') throw busy();
    const user = await this.user(code);
    const list = Array.isArray(ops) ? ops : [];
    let results;
    try {
      this.tx(() => { results = list.map((op) => runTableOp(this.sql, user, op || {})); });
    } catch (error) {
      throw error instanceof Error ? scriptFailure(error.message) : error;
    }
    const writes = list.filter((op) => op && op.op !== 'read' && !SHEET_TABS.includes(op.tab));
    if (writes.length) {
      this.sql('INSERT INTO queue (code, ops) VALUES (?, ?)', code, JSON.stringify(writes));
      this.schedule(0);
    }
    // シートが正のタブ（コース）は、古くなっていたら裏で読み直す
    if (list.some((op) => SHEET_TABS.includes(op?.tab)) && this.now() - Number(this.meta('sheetTabsAt') || 0) >= this.sheetTabFreshMs) {
      this.setMeta('sheetTabsAt', this.now());
      this.background(this.pull(code, SHEET_TABS).catch(() => {}));
    }
    return { mode, results };
  }

  /** シートからタブを読み込んで、データベースの中身を入れ替える。 */
  async pull(code, tabs) {
    const data = await callAppsScript({ action: 'run', code, ops: tabs.map((tab) => ({ op: 'read', tab })) });
    this.tx(() => { tabs.forEach((tab, i) => importTab(this.sql, tab, data.results[i]?.rows ?? [])); });
  }

  /* ---------- シートへ写す ---------- */

  waiting() { return Number(this.sql('SELECT COUNT(*) AS n FROM queue WHERE parked = 0')[0].n); }
  parked() { return Number(this.sql('SELECT COUNT(*) AS n FROM queue WHERE parked = 1')[0].n); }

  /** 写し待ちを、古い順にシートへ送る。同じ人の続きはまとめて1回で送る。 */
  flush({ budgetMs = 20000 } = {}) {
    this.flushing ??= this.flushNow(budgetMs).finally(() => { this.flushing = null; });
    return this.flushing;
  }

  async flushNow(budgetMs) {
    const start = this.now();
    while (this.now() - start < budgetMs) {
      const head = this.sql('SELECT seq, code, ops, tries FROM queue WHERE parked = 0 ORDER BY seq LIMIT 10');
      if (!head.length) return;
      const batch = [];
      for (const item of head) { if (item.code !== head[0].code) break; batch.push(item); }
      try {
        await callAppsScript({ action: 'run', code: head[0].code, ops: batch.flatMap((item) => JSON.parse(item.ops)) });
        for (const item of batch) this.sql('DELETE FROM queue WHERE seq = ?', item.seq);
        this.setMeta('mirrorAt', this.now());
        this.setMeta('mirrorErr', '');
      } catch (error) {
        const why = asText(error);
        if (error?.code === 'unauthorized' || error?.code === 'forbidden') {
          // その人のコードではもう書けない（止めたコードなど）：よけておき、管理者が写し直す
          this.sql('UPDATE queue SET parked = 1, err = ? WHERE seq = ?', why, head[0].seq);
          continue;
        }
        const tries = Number(head[0].tries) + 1;
        this.sql('UPDATE queue SET tries = ?, err = ? WHERE seq = ?', tries, why, head[0].seq);
        this.setMeta('mirrorErr', why);
        this.schedule(Math.min(5000 * 2 ** Math.min(tries - 1, 7), 10 * 60e3));
        return;
      }
    }
    if (this.waiting()) this.schedule(0);
  }

  /* ---------- 管理 ---------- */

  status() {
    const rows = {};
    for (const tab of [...DATA_TABS, ...SHEET_TABS]) rows[tab] = countRows(this.sql, tab);
    return {
      mode: this.mode(),
      waiting: this.waiting(),
      parked: this.parked(),
      mirrorAt: Number(this.meta('mirrorAt') || 0),
      mirrorErr: this.meta('mirrorErr'),
      switchedAt: Number(this.meta('switchedAt') || 0),
      rows,
    };
  }

  /** 写し待ちを全部シートへ送り切る。残っていれば断る。 */
  async drain() {
    for (let i = 0; i < 5 && this.waiting(); i += 1) await this.flush({ budgetMs: 25000 });
    const left = this.waiting() + this.parked();
    if (left) throw { status: 409, code: 'not_synced', message: `シートへ写せていない記録が ${left} 件あります。少し待ってから、もう一度お試しください。`, detail: this.meta('mirrorErr') };
  }

  async admin({ code, do: what }) {
    const hash = await sha256(code);
    const user = await this.verifyUser(code, hash);
    if (!user.admin) throw scriptFailure('admin');
    const mode = this.mode();
    if (what === 'status') return this.status();
    if (mode !== 'sheet' && mode !== 'db') throw busy();
    const switching = async (work, after) => {
      this.setMeta('switchFrom', mode);
      this.setMeta('switchAt', this.now());
      this.setMeta('mode', 'switching');
      try { await work(); this.setMeta('mode', after); } catch (error) { this.setMeta('mode', mode); throw error; }
    };
    if (what === 'toDb') {
      // シートの全部を読み込んでから、データベースを正にする
      if (mode === 'sheet') await switching(async () => { await this.pull(code, [...DATA_TABS, ...SHEET_TABS]); this.setMeta('sheetTabsAt', this.now()); this.setMeta('switchedAt', this.now()); }, 'db');
      return this.status();
    }
    if (what === 'toSheet') {
      // 写し残しが無いことを確かめてから、シートに直接書く形へ戻す
      if (mode === 'db') await switching(async () => { await this.drain(); this.setMeta('switchedAt', this.now()); }, 'sheet');
      return this.status();
    }
    if (mode !== 'db') throw { status: 409, code: 'invalid', message: 'いまの保存先はシートです。' };
    if (what === 'pull') {
      // シートを手で直したとき：写し残しを送り切ってから、シートの内容で入れ替える
      await switching(async () => { await this.drain(); await this.pull(code, [...DATA_TABS, ...SHEET_TABS]); this.setMeta('sheetTabsAt', this.now()); }, 'db');
      return this.status();
    }
    if (what === 'retry') {
      // よけてあった分を、管理者のコードで写し直す
      this.sql(`UPDATE queue SET parked = 0, tries = 0, err = '', code = ? WHERE parked = 1`, code);
      await this.flush({ budgetMs: 25000 });
      return this.status();
    }
    throw scriptFailure('action');
  }
}
