/**
 * 戻り時間の目安（決まった計算）。道路の所要時間（Google）が取れないときに使う。
 * 2地点の直線距離に回り道の分（1.3 倍）を掛け、平均の速さ 20 km/h で割る（SBS配送ツールと同じ目安）。
 */

/** 出発地点（メゾン新高島平）の位置。国土地理院の住所検索（2026-11-29）で「東京都板橋区高島平七丁目35-3」を引いた値。 */
export const DEPARTURE_POINT = Object.freeze({ lat: 35.792, lng: 139.65361 });

export const ROUGH = Object.freeze({ roadFactor: 1.3, speedKmh: 20 });

/** 位置として使えるか（日本のあたりの緯度・経度か）。 */
export function isPoint(p) {
  const lat = Number(p?.lat);
  const lng = Number(p?.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= 20 && lat <= 46 && lng >= 122 && lng <= 154;
}

/** 2地点の直線距離（km）。 */
export function distanceKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 直線距離からの所要時間の目安（分、切り上げ。最低 5 分）。 */
export function roughMinutes(km, { roadFactor, speedKmh } = ROUGH) {
  return Math.max(5, Math.ceil(((km * roadFactor) / speedKmh) * 60));
}
