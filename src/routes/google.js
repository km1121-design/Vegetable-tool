/**
 * 道路の所要時間（渋滞の予測込み）を Google の Routes API で取る（SBS配送ツールと同じ作り）。
 * キー（GOOGLE_ROUTES_KEY）はサーバーの環境変数にだけ置き、画面へは渡さない。
 */

const ENDPOINT = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const TIMEOUT_MS = 15000;

export function routesKey() {
  return process.env.GOOGLE_ROUTES_KEY?.trim() || null;
}

/** {lat,lng} か {address} を Routes API の地点にする。 */
const waypoint = (p) => (p.address
  ? { address: p.address }
  : { location: { latLng: { latitude: Number(p.lat), longitude: Number(p.lng) } } });

/** "754s" → 754。読めなければ null。 */
export function parseSeconds(value) {
  const m = String(value ?? '').match(/^(\d+(?:\.\d+)?)s$/);
  return m ? Number(m[1]) : null;
}

/** 今出たときの、from から to までの所要時間（秒）と距離（m）。 */
export async function travel(from, to, { key = routesKey(), fetchImpl = (...args) => fetch(...args) } = {}) {
  if (!key) throw { status: 501, code: 'not_configured', message: '道路の所要時間の設定（GOOGLE_ROUTES_KEY）がありません。' };
  let response;
  try {
    response = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        // 要る項目だけ（返す量と料金の区分を抑える）
        'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters',
      },
      body: JSON.stringify({
        origin: waypoint(from),
        destination: waypoint(to),
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        languageCode: 'ja-JP',
        units: 'METRIC',
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw { status: 502, code: 'network', message: '道路の所要時間を取れませんでした。', detail: String(error?.name ?? error).slice(0, 60) };
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const status = data?.error?.status ?? '';
    const quota = response.status === 429 || status === 'RESOURCE_EXHAUSTED';
    // キーは含めない（Google のエラーの種類だけ）
    throw { status: quota ? 429 : 502, code: quota ? 'rate_limited' : 'server', message: '道路の所要時間を取れませんでした。', detail: `HTTP ${response.status} ${String(status).slice(0, 40)}` };
  }
  const route = data?.routes?.[0];
  const seconds = parseSeconds(route?.duration);
  if (seconds === null) throw { status: 502, code: 'server', message: '道路の所要時間の答えが読めませんでした。' };
  return { seconds, meters: Number(route.distanceMeters) || 0 };
}
