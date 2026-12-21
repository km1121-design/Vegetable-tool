/**
 * API の失敗を、画面に出す形にする。
 *   - 自分で投げた失敗（{ status, code, message } の形）は、その文のまま返す
 *   - 思いがけない失敗（Error。実行環境の英語の文など）は、英語のまま画面に出さない。
 *     「一時的」として返し、画面は読み込みなら1回だけ自動でやり直す
 */
export function failBody(error, fallback = '処理に失敗しました。') {
  if (error instanceof Error) {
    return { status: 503, body: { code: 'temporary', error: '一時的に処理できませんでした。少し待って、もう一度お試しください。' } };
  }
  return {
    status: error?.status ?? 500,
    body: { code: error?.code ?? 'server', error: error?.message ?? fallback, ...(error?.detail ? { detail: error.detail } : {}) },
  };
}
