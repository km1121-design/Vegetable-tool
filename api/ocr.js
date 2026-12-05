/**
 * 配送リストの写真を読み取る（Gemini）。読み取った行を返すだけで、保存はしない。
 *
 *   POST {image: 'data:image/jpeg;base64,...'}  → {rows, total, checked}
 *
 * 画面は返った rows を /api/day の preview・save（rows）に渡し、PDF と同じ確かめの画面を出す。
 */

import { requireUser } from '../src/auth/users.js';
import { cleanRows } from '../src/domain/route.js';
import { readListPhoto } from '../src/ocr/gemini.js';

const MAX_IMAGE = 8_000_000;

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') return response.status(405).json({ code: 'invalid', error: 'POST で呼んでください。' });
  const user = await requireUser(request, response);
  if (!user) return;
  const m = String(request.body?.image ?? '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return response.status(400).json({ code: 'invalid', error: '写真の形が正しくありません。もう一度選んでください。' });
  if (m[2].length > MAX_IMAGE) return response.status(400).json({ code: 'invalid', error: '写真が大きすぎます。' });
  try {
    const { rows } = await readListPhoto({ mime: m[1], data: m[2] });
    const { stops, checked } = cleanRows(rows);
    if (!stops.length) return response.status(400).json({ code: 'invalid', error: '写真から配送先を読み取れませんでした。表がまっすぐ・明るく写るように撮り直してください。' });
    return response.status(200).json({ rows: stops, total: stops.length, checked });
  } catch (error) {
    console.error('[ocr]', error?.code, error?.detail ?? error);
    return response.status(error?.status ?? 500).json({ code: error?.code ?? 'server', error: error?.message ?? '写真を読み取れませんでした。' });
  }
}
