import { createClient } from '@supabase/supabase-js';
import { validateFrames, sanitizeAgeGroup, decideQuota, buildMessages } from './_analyzeCore.mjs';

// レート制限: 同じ施設から1分間に5回まで。
// サーバーのインスタンスごとのメモリで数える簡易方式（完全ではないが、
// 連続呼び出しによる費用の垂れ流しを抑える。月回数の上限はDB側で厳密に判定する）。
const RATE_LIMIT_PER_MINUTE = 5;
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

// 回数を1回分「予約」する。同時呼び出しで上限を超えないよう、
// 読んだ値と一致するときだけ更新する（楽観ロック）。失敗したら再判定する。
async function reserveQuota(supabase, facilityId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: settings, error } = await supabase
      .from('facility_settings')
      .select('facility_id, plan, approved, monthly_analysis_count, analysis_month')
      .eq('facility_id', facilityId)
      .maybeSingle();
    if (error) throw error;

    const decision = decideQuota(settings);
    if (!decision.allowed) return decision;

    let query = supabase
      .from('facility_settings')
      .update({
        monthly_analysis_count: decision.nextCount,
        analysis_month: decision.month,
        updated_at: new Date().toISOString(),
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

// 解析に失敗したとき、予約した1回分を戻す（ベストエフォート）。
async function releaseQuota(supabase, facilityId, decision) {
  try {
    await supabase
      .from('facility_settings')
      .update({ monthly_analysis_count: decision.used, updated_at: new Date().toISOString() })
      .eq('facility_id', facilityId)
      .eq('analysis_month', decision.month)
      .eq('monthly_analysis_count', decision.nextCount);
  } catch (e) {
    console.error('回数の戻しに失敗しました', e);
  }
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

  // クライアントからは画像（frames）と利用者IDだけを受け取る。
  // プロンプト（messages）は受け取らない。送られても無視する。
  const { frames, patientId } = req.body || {};
  const validated = validateFrames(frames);
  if (validated.error) {
    return res.status(validated.status).json({ error: validated.error });
  }

  let supabase;
  let facilityId;
  let decision;
  try {
    supabase = createClient(
      process.env.VITE_SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      { auth: { autoRefreshToken: false, persistSession: false } }
    );

    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData || !userData.user) {
      return res.status(403).json({ error: 'ログイン情報が無効です。再度ログインしてください。' });
    }
    const user = userData.user;

    facilityId = await resolveFacilityId(supabase, user);

    if (!checkRateLimit(facilityId)) {
      return res.status(429).json({ error: '短時間に解析が集中しています。1分ほど待ってから再度お試しください。' });
    }

    // 承認状態・プラン・今月の回数をサーバー側で確認し、1回分を予約する。
    // クイック解析（patientIdなし）も同じ枠で数える。
    decision = await reserveQuota(supabase, facilityId);
    if (!decision.allowed) {
      return res.status(decision.status).json({ error: decision.error });
    }

    // 利用者が指定された場合は、自施設の利用者か確認し、
    // 年代と過去履歴はサーバー側で取得する（クライアントの申告を信用しない）。
    let ageGroup = '';
    let history = [];
    if (patientId) {
      const { data: patient } = await supabase
        .from('patients')
        .select('id, age_group')
        .eq('id', patientId)
        .eq('facility_id', facilityId)
        .maybeSingle();
      if (!patient) {
        await releaseQuota(supabase, facilityId, decision);
        return res.status(404).json({ error: '利用者が見つかりません' });
      }
      ageGroup = sanitizeAgeGroup(patient.age_group);
      const { data: rows } = await supabase
        .from('gait_analyses')
        .select('result_text, analyzed_at')
        .eq('patient_id', patientId)
        .eq('facility_id', facilityId)
        .order('analyzed_at', { ascending: false })
        .limit(3);
      history = (rows || []).map((row) => {
        try { return { ...JSON.parse(row.result_text), date: row.analyzed_at }; }
        catch { return null; }
      }).filter(Boolean);
    }

    const messages = buildMessages(validated.frames, history, ageGroup);

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 16000,
        temperature: 0,
        messages,
      }),
    });

    const data = await response.json();
    if (!response.ok || data.error) {
      await releaseQuota(supabase, facilityId, decision);
      console.error('Anthropic APIエラー', response.status, data.error?.type || '');
      return res.status(502).json({ error: 'AI解析に失敗しました。しばらく待ってから再度お試しください。' });
    }

    return res.status(200).json({
      ...data,
      analysis_usage: { monthly_analysis_count: decision.nextCount, analysis_month: decision.month },
    });
  } catch (error) {
    if (supabase && facilityId && decision && decision.reserved) {
      await releaseQuota(supabase, facilityId, decision);
    }
    console.error('解析APIエラー', error);
    return res.status(500).json({ error: '解析に失敗しました。しばらく待ってから再度お試しください。' });
  }
}
