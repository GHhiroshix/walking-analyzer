// 解析APIへ送るアクセストークンを、期限切れでない状態に保つための小道具。
// 画面のstateに残った古いトークンをそのまま送ると、自動更新が間に合わなかった
// とき（タブを放置・スリープ復帰など）に「ログイン情報が無効です」になる。

const REFRESH_MARGIN_SECONDS = 120;

// expires_at は秒単位のUNIX時刻。期限まで余裕がなければ更新対象。
export function tokenExpiresSoon(session, nowMs = Date.now(), marginSeconds = REFRESH_MARGIN_SECONDS) {
  if (!session || !session.access_token) return true;
  const expiresAt = Number(session.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  return expiresAt * 1000 - nowMs <= marginSeconds * 1000;
}

export function tokenAlreadyExpired(session, nowMs = Date.now()) {
  if (!session || !session.access_token) return true;
  const expiresAt = Number(session.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  return expiresAt * 1000 <= nowMs;
}

// サーバーが「ログインが無効」と返した応答かどうか。
// 承認待ち・回数上限などの403はログインの問題ではないので対象外。
export function isAuthErrorResponse(status, data) {
  if (status === 401) return true;
  const message = typeof data?.error === "string" ? data.error : "";
  return status === 403 && /ログイン/.test(message);
}

// 新しいトークンを取得する。期限が近い・切れている場合は更新してから返す。
// 更新に失敗しても、まだ期限内のトークンならそれを返す（使える可能性がある）。
// 期限切れで更新もできない場合は null（＝再ログインが必要）。
export async function getFreshAccessToken(auth, { forceRefresh = false, nowMs = Date.now() } = {}) {
  if (forceRefresh) {
    const { data, error } = await auth.refreshSession();
    if (!error && data?.session?.access_token) return data.session.access_token;
    return null;
  }
  const { data } = await auth.getSession();
  const session = data?.session ?? null;
  if (!session?.access_token) return null;
  if (!tokenExpiresSoon(session, nowMs)) return session.access_token;
  const { data: refreshed, error } = await auth.refreshSession();
  if (!error && refreshed?.session?.access_token) return refreshed.session.access_token;
  return tokenAlreadyExpired(session, nowMs) ? null : session.access_token;
}

// 認証付きでJSONをPOSTする。ログイン無効が返ったら、トークンを1回だけ
// 更新して再試行する（サーバー側は認証で弾いているので、回数の予約など
// 副作用はまだ起きておらず、再試行しても二重にはならない）。
export async function postJsonWithAuthRetry(auth, fetchImpl, url, payload) {
  const send = async (token) => {
    const resp = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": token ? `Bearer ${token}` : "",
      },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, ok: resp.ok, data };
  };

  const token = await getFreshAccessToken(auth);
  const first = await send(token);
  if (!isAuthErrorResponse(first.status, first.data)) return first;

  const refreshedToken = await getFreshAccessToken(auth, { forceRefresh: true });
  if (!refreshedToken || refreshedToken === token) return first;
  return send(refreshedToken);
}
