/**
 * 出発地点（メゾン新高島平）へ戻るまでの時間の予測。
 *
 *   POST {lat, lng}      … 今いる場所（スマホの位置）から
 *   POST {from: '住所'}  … 位置が使えないとき、最後に完了した配送先の住所から
 *   → {minutes, source: 'road' | 'distance', km}
 *
 * まず Google の道路の所要時間（渋滞の予測込み）。キーが無い・上限・失敗のときは、
 * 位置があれば直線距離からの目安（source: 'distance'）。どちらも無理なら minutes: null。
 */

import { requireUser } from '../src/auth/users.js';
import { DEPARTURE } from '../src/domain/route.js';
import { DEPARTURE_POINT, isPoint, distanceKm, roughMinutes } from '../src/domain/eta.js';
import { travel, routesKey } from '../src/routes/google.js';

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  if (request.method !== 'POST') return response.status(405).json({ code: 'invalid', error: 'POST で呼んでください。' });
  const user = await requireUser(request, response);
  if (!user) return;

  const body = request.body ?? {};
  const point = isPoint(body) ? { lat: Number(body.lat), lng: Number(body.lng) } : null;
  const address = String(body.from ?? '').trim().slice(0, 200);
  if (!point && !address) return response.status(400).json({ code: 'invalid', error: '今いる場所が分かりません。' });

  if (routesKey()) {
    try {
      const road = await travel(point ?? { address }, DEPARTURE_POINT);
      return response.status(200).json({ minutes: Math.max(1, Math.ceil(road.seconds / 60)), source: 'road', km: Math.round(road.meters / 100) / 10 });
    } catch (error) {
      console.error('[eta]', error?.code, error?.detail ?? '');
    }
  }
  if (point) {
    const km = distanceKm(point, DEPARTURE_POINT);
    return response.status(200).json({ minutes: roughMinutes(km), source: 'distance', km: Math.round(km * 10) / 10 });
  }
  return response.status(200).json({ minutes: null, source: null, to: DEPARTURE });
}
