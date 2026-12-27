/**
 * 配送リストの写真から表を読み取る（Google の Gemini）。
 * AI に任せるのは文字の読み取り（書き写し）だけ。並べ方・完了・件数は今まで通り決まった計算で行う。
 * キー（GEMINI_API_KEY）はサーバーの環境変数にだけ置き、画面へは渡さない。部品は使わず、REST で直接呼ぶ。
 */

const DEFAULT_MODEL = 'gemini-3.6-flash';
const TIMEOUT_MS = 90000;
const RETRY_DELAYS_MS = [1500, 4000];

export const ocrKey = () => process.env.GEMINI_API_KEY?.trim() || null;
export const ocrModel = () => process.env.OCR_MODEL?.trim() || DEFAULT_MODEL;

export const OCR_PROMPT = `この写真は、配送先の一覧表（列：会社名（「店舗名」「店名」と書いてあることもある）・住所・備考。左に ✔ の列があることもある）です。
表の行を上から順に、写っている文字のとおりに書き写してください。

決まり:
- 推測で補わない。読めない・空欄のところは "" にする。
- 1行＝1件。会社名が空の行（見出し・区切りの行）は配送先にしない。
- 「1便→…」「2便→…」のような区切りの行があれば、その下の件の run を "1便" "2便" にする。区切りが無ければ run は "" 。
- ✔（チェック）の印がある件は checked を true、無ければ false。
- 備考が何行かにわかれていれば、改行（\\n）でつなぐ。
- 数字・記号（〒、-、番地、キーボックスの番号など）は写っているとおりに。全角・半角は直さなくてよい。
- 表の外の文字（メモ・写り込み）は入れない。`;

export const OCR_SCHEMA = {
  type: 'OBJECT',
  properties: {
    rows: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          run: { type: 'STRING' },
          checked: { type: 'BOOLEAN' },
          name: { type: 'STRING' },
          address: { type: 'STRING' },
          note: { type: 'STRING' },
        },
        required: ['name', 'address', 'note'],
      },
    },
  },
  required: ['rows'],
};

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const transient = (status, text) => [429, 500, 502, 503, 504].includes(status) || /UNAVAILABLE|INTERNAL|overloaded|DEADLINE/i.test(text);

/**
 * 写真（data:image/...;base64,...）から行を読み取る。返り値 {rows: [{run, checked, name, address, note}]}。
 * 失敗は {status, code, message} を投げる（キーやモデル名は含めない）。
 */
export async function readListPhoto({ mime, data }, { key = ocrKey(), model = ocrModel(), fetchImpl = (...a) => fetch(...a), retryDelays = RETRY_DELAYS_MS } = {}) {
  if (!key) throw { status: 501, code: 'not_configured', message: '写真の読み取りの設定（GEMINI_API_KEY）がまだありません。事務所に伝えてください。' };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = (thinking) => JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: OCR_PROMPT }, { inline_data: { mime_type: mime, data } }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: OCR_SCHEMA,
      maxOutputTokens: 32768,
      ...(thinking ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } } : {}),
    },
  });
  let thinking = true;
  for (let attempt = 0; ; attempt += 1) {
    let res;
    let text = '';
    try {
      res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: body(thinking), signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await res.text();
    } catch (error) {
      if (attempt < retryDelays.length) { await wait(retryDelays[attempt]); continue; }
      throw { status: 502, code: 'network', message: '写真の読み取りにつながりませんでした。電波の良いところでもう一度試してください。', detail: String(error?.name ?? error).slice(0, 60) };
    }
    if (!res.ok) {
      // 思考の指定を受け付けないモデルなら、指定なしでやり直す
      if (thinking && res.status === 400 && /thinking/i.test(text)) { thinking = false; continue; }
      if (transient(res.status, text) && attempt < retryDelays.length) { await wait(retryDelays[attempt]); continue; }
      const status = (text.match(/"status":\s*"([A-Z_]+)"/) || [])[1] || '';
      throw { status: res.status === 429 ? 429 : 502, code: res.status === 429 ? 'rate_limited' : 'server', message: '写真を読み取れませんでした。少し待ってもう一度試してください。', detail: `HTTP ${res.status} ${status}`.trim() };
    }
    let parsed;
    try {
      const json = JSON.parse(text);
      const out = (json?.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('');
      parsed = JSON.parse(out);
    } catch {
      throw { status: 502, code: 'server', message: '写真の読み取り結果が読めませんでした。もう一度試してください。' };
    }
    return { rows: Array.isArray(parsed?.rows) ? parsed.rows : [] };
  }
}
