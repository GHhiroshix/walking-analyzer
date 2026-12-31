import { createClient } from '@supabase/supabase-js';

// 注意: 判定ロジックは api/_analyzeCore.mjs と同じ内容をここに直接書いている。
// Vercel上で .mjs の読み込みに失敗して関数が起動しない問題があったため、
// このファイル単体で動く形にした。変更時は _analyzeCore.mjs（テスト用）も合わせること。
const FREE_MONTHLY_LIMIT = 10;

// サーバー用キーの種類を判定する（値そのものは扱わない・出さない）。
// service_role でないキー（anon等）だとRLSに弾かれて 42501 になるため、
// 設定ミスを画面で分かるようにする。
function serviceKeyKind(key) {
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

function currentMonthKey(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return `${jst.getUTCFullYear()}-${String(jst.getUTCMonth() + 1).padStart(2, '0')}`;
}

function decideQuota(settings, now = new Date()) {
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

// 骨格解析はブラウザ内（MediaPipe）で行うため、このAPIは
// 承認状態・プラン・今月の回数の門番だけを担う。動画・画像は受け取らない。
//   action: "check"   … 解析してよいかだけ確認（回数は増やさない）
//   action: "reserve" … 1回分を予約して回数を増やす（品質ゲート通過後に呼ぶ）
//   action: "release" … 保存に失敗したとき予約を戻す

// レート制限: 同じ施設から1分間に20回まで（check/reserve/release 合算）。
const RATE_LIMIT_PER_MINUTE = 20;
const rateLog = new Map(); // facilityId -> 呼び出し時刻(ms)の配列

function checkRateLimit(facilityId, now = Date.now()) {
  const recent = (rateLog.get(facilityId) || []).filter((t) => now - t < 60 * 1000);
  if (recent.length >= RATE_LIMIT_PER_MINUTE) {
    rateLog.set(facilityId, recent);
    return false;
  }
  recent.push(now);
  rateLog.set(facilityId, recent);
  return true;
}

// ログインした人がどの施設の解析か決める。
// スタッフとして他施設に登録されていればその施設、それ以外は本人の施設。
async function resolveFacilityId(supabase, user) {
  if (user.email) {
    const { data } = await supabase
      .from('staffs')
      .select('role, facility_id')
      .eq('email', user.email);
    const staffRow = (data || []).find((r) => r.role === 'staff' && r.facility_id && r.facility_id !== user.id);
    if (staffRow) return staffRow.facility_id;
  }
  return user.id;
}

async function loadSettings(supabase, facilityId) {
  const { data, error } = await supabase
    .from('facility_settings')
    .select('facility_id, plan, approved, monthly_analysis_count, analysis_month')
    .eq('facility_id', facilityId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

// 回数を1回分「予約」する。同時呼び出しで上限を超えないよう、
// 読んだ値と一致するときだけ更新する（楽観ロック）。失敗したら再判定する。
async function reserveQuota(supabase, facilityId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const settings = await loadSettings(supabase, facilityId);
    const decision = decideQuota(settings);
    if (!decision.allowed) return decision;

    let query = supabase
      .from('facility_settings')
      .update({
        monthly_analysis_count: decision.nextCount,
        analysis_month: decision.month,
      })
      .eq('facility_id', facilityId)
      .eq('approved', true);
    query = settings.analysis_month == null
      ? query.is('analysis_month', null)
      : query.eq('analysis_month', settings.analysis_month);
    query = settings.monthly_analysis_count == null
      ? query.is('monthly_analysis_count', null)
      : query.eq('monthly_analysis_count', settings.monthly_analysis_count);

    const { data: updated, error: updateError } = await query.select('facility_id');
    if (updateError) throw updateError;
    if (updated && updated.length === 1) {
      return { ...decision, reserved: true };
    }
  }
  return { allowed: false, status: 429, error: 'アクセスが集中しています。しばらく待ってから再度お試しください。' };
}

// 予約した1回分を戻す（保存失敗時。予約時の値と一致するときだけ）。
async function releaseQuota(supabase, facilityId, month, nextCount) {
  if (!month || !Number.isInteger(nextCount) || nextCount < 1) return;
  await supabase
    .from('facility_settings')
    .update({ monthly_analysis_count: nextCount - 1 })
    .eq('facility_id', facilityId)
    .eq('analysis_month', month)
    .eq('monthly_analysis_count', nextCount);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace('Bearer ', '');
  if (!token) {
    return res.status(401).json({ error: 'ログインが必要です' });
  }
  const { action, patientId, month, nextCount } = req.body || {};
  if (!['check', 'reserve', 'release'].includes(action)) {
    return res.status(400).json({ error: '不正なリクエストです' });
  }

  let stage = '初期化';
  try {
    const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
    const kind = serviceKeyKind(serviceKey);
    if (!supabaseUrl || kind === 'missing') {
      return res.status(500).json({ error: 'サーバー設定エラー: SupabaseのURLまたはサーバー用キーが未設定です（Vercelの環境変数を確認してください）。' });
    }
    if (kind !== 'service_role' && kind !== 'unknown') {
      return res.status(500).json({ error: `サーバー設定エラー: SUPABASE_SERVICE_ROLE_KEY に ${kind} キーが入っています。Supabaseの service_role キーに差し替えてください。` });
    }
    const supabase = createClient(
      supabaseUrl,
      serviceKey,
      { auth: { autoRefreshToken: false, persistSession: false } }
    );
    stage = 'ログイン確認';
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData || !userData.user) {
      return res.status(401).json({ error: 'ログイン情報が無効です。再度ログインしてください。' });
    }
    stage = '施設の特定';
    const facilityId = await resolveFacilityId(supabase, userData.user);

    if (!checkRateLimit(facilityId)) {
      return res.status(429).json({ error: '短時間に操作が集中しています。1分ほど待ってから再度お試しください。' });
    }

    stage = action === 'check' ? '承認・回数の確認' : action === 'reserve' ? '回数の予約' : '回数の返却';
    if (action === 'release') {
      await releaseQuota(supabase, facilityId, month, nextCount);
      return res.status(200).json({ ok: true });
    }

    // 利用者が指定された場合は、自施設の利用者か確認する
    if (patientId) {
      const { data: patient } = await supabase
        .from('patients')
        .select('id')
        .eq('id', patientId)
        .eq('facility_id', facilityId)
        .maybeSingle();
      if (!patient) {
        return res.status(404).json({ error: '利用者が見つかりません' });
      }
    }

    if (action === 'check') {
      const decision = decideQuota(await loadSettings(supabase, facilityId));
      if (!decision.allowed) return res.status(decision.status).json({ error: decision.error });
      return res.status(200).json({ ok: true });
    }

    // reserve: クイック解析（patientIdなし）も同じ枠で数える
    const decision = await reserveQuota(supabase, facilityId);
    if (!decision.allowed) return res.status(decision.status).json({ error: decision.error });
    return res.status(200).json({
      ok: true,
      analysis_usage: { monthly_analysis_count: decision.nextCount, analysis_month: decision.month },
    });
  } catch (error) {
    console.error('解析APIエラー', stage, error);
    const code = error && (error.code || error.status) ? `（${error.code || error.status}）` : '';
    return res.status(500).json({ error: `解析に失敗しました（${stage}でエラー${code}）。しばらく待ってから再度お試しください。` });
  }
}
