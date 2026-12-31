// 解析の門番（承認・回数）の純粋ロジック（テスト用）。
// 本番の api/analyze.js は Vercel での .mjs 読み込み失敗を避けるため
// 同じ内容を直接持っている。変更時は両方を合わせること。
// 骨格解析そのものはブラウザ内（MediaPipe）で行い、動画・画像はサーバーに送らない。
// サーバーは「解析してよいか」の判定と回数カウントだけを担う。

export const FREE_MONTHLY_LIMIT = 10;

export function currentMonthKey(now = new Date()) {
  // 日本時間の年月で数える
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return `${jst.getUTCFullYear()}-${String(jst.getUTCMonth() + 1).padStart(2, '0')}`;
}

// 施設設定から「解析してよいか」と予約後の回数を決める。
// settings が無い／未承認は fail-closed（解析させない）。
export function decideQuota(settings, now = new Date()) {
  if (!settings || settings.approved !== true) {
    return { allowed: false, status: 403, error: '施設の承認が完了していないため、解析できません。' };
  }
  const month = currentMonthKey(now);
  const used = settings.analysis_month === month ? (settings.monthly_analysis_count || 0) : 0;
  if (settings.plan !== 'pro' && used >= FREE_MONTHLY_LIMIT) {
    return { allowed: false, status: 403, error: `今月の無料プランの解析回数（${FREE_MONTHLY_LIMIT}回）に達しました。有料プランへのアップグレードをご検討ください。`, used, month };
  }
  return { allowed: true, used, month, nextCount: used + 1 };
}

// サーバー用キーの種類を判定する（値そのものは扱わない・出さない）。
// service_role でないキー（anon等）だとRLSに弾かれて 42501 になるため、
// 設定ミスを画面で分かるようにする。
export function serviceKeyKind(key) {
  if (!key) return 'missing';
  if (key.startsWith('sb_secret_')) return 'service_role';
  if (key.startsWith('sb_publishable_')) return 'anon';
  const parts = key.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
      if (payload && typeof payload.role === 'string') return payload.role;
    } catch { /* 判定できない形式はそのまま使ってみる */ }
  }
  return 'unknown';
}
