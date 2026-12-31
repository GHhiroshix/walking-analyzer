// 解析APIの純粋ロジック（プロンプト組み立て・入力検証・枠判定）。
// クライアントからは画像と最小限のメタ情報だけを受け取り、
// プロンプトはここ（サーバー側）で組み立てる。

export const FREE_MONTHLY_LIMIT = 10;
export const MAX_FRAMES = 20;
export const MAX_FRAME_BASE64_LENGTH = 8 * 1024 * 1024;
export const MAX_TOTAL_BASE64_LENGTH = 40 * 1024 * 1024;

function formatTime(s) { return `${Math.floor(s/60).toString().padStart(2,"0")}:${Math.floor(s%60).toString().padStart(2,"0")}`; }
function formatDate(iso) { const d = new Date(iso); return isNaN(d) ? "" : `${d.getFullYear()}/${String(d.getMonth()+1).padStart(2,"0")}/${String(d.getDate()).padStart(2,"0")}`; }

export const buildPrompt = (frameCount, history, ageGroup) => {
  const hasHistory = history && history.length > 0;
  const historyBlock = hasHistory
    ? `\n【過去の測定履歴（最新${Math.min(history.length,3)}回）】\n${history.slice(0,3).map((h,i) => `[${i+1}回前 ${formatDate(h.date)}] スコア:${h.score} 課題:${(h.issues||[]).map(x=>x.title).join("・")} 体操:${(h.exercises||[]).map(x=>x.name).join("・")}`).join("\n")}\n前回の体操から進捗を考慮し難易度を上げるか別のアプローチを提案してください。progressフィールドに前回比コメントを記載してください。`
    : `\n初回測定です。基本的な改善体操を提案してください。progressフィールドはnullにしてください。`;
  return `あなたは高齢者介護施設のスタッフと利用者のご家族に説明する立場の理学療法士です。
添付された${frameCount}枚の歩行動画フレーム画像（時系列順）を分析し、歩行動作を評価してください。

【撮影上の注意】
- カメラを横に動かしながら撮影している場合があります。各フレームの瞬間的な姿勢・関節角度・重心を中心に評価し、フレーム間の位置変化は歩行の評価に用いないでください。
- 全身が映っていないフレームは除外し、有効なフレームのみで判断してください。

【補助具・環境の検出】
- 杖（一本杖・四点杖・ロフストランドクラッチなど）、歩行器、シルバーカーなどを検出してください。
- 壁や廊下の手すりも検出してください。
- 補助具・手すりの使い方が適切か（荷重・高さ・グリップ位置）も評価してください。
- 体操提案は補助具の有無・種類に合わせた内容にしてください。
- 映像内で本人が手で押しながら歩いている4輪または3輪の歩行補助具は、見た目がベビーカーに似ていても「歩行器」または「シルバーカー」として判定してください。付き添いの人が押している場合のみベビーカーと判定してください。
${historyBlock}
【年代情報】
${ageGroup ? `この方の年代は「${ageGroup}」です。年代別の標準歩行速度と比較して、忖度せず客観的に評価してください。標準的なら「標準的な速度です」、遅ければ「同年代の標準（毎秒〇m前後）よりやや遅く、フレイル傾向が見られます」のように、年代を踏まえた率直な評価をしてください。` : "年代情報が未登録のため、一般的な高齢者の標準値で評価してください。"}

【歩行速度の推定 — 必ず含めること】
- 動画のフレーム間の時間と歩数・歩幅を画像から判断し、毎秒の歩行速度（m/秒）を具体的な数値で推定してください。
- 推定値は「速度：毎秒○.○m」の形式にしてください。
- 年代別の標準値（参考：60代 毎秒1.0〜1.2m、70代 毎秒0.9〜1.1m、80代 毎秒0.7〜0.9m、90代以上 毎秒0.5〜0.7m、補助具使用時はこれより遅くなるのが通常）と比較し、speedCommentフィールドに客観的な評価を記載してください。お世辞は禁止です。
【スコアの決まり — 必ず守ること】
- scoreは0〜100の整数で返してください。
- 前回のスコアを参考にしてはいけません。毎回独立して客観的に採点してください。
- お世辞や励ましのためにスコアを高くしないでください。事実のみで採点してください。
- 補助具（杖・歩行器・シルバーカーなど）の使用そのものは減点対象にしないでください。ただし、点数を無理に底上げすることも禁止です。実際の歩行の安定性・バランス・転倒リスクを見たまま正直に採点してください。
- ふらつきや不安定さが見られる場合は、補助具の有無にかかわらず、その危険度に応じて正直に低い点数をつけてください。

【採点ルーブリック（補助具なし歩行は70点スタート）】
以下の項目で加点・減点してください：
- 歩幅の左右差：ほぼ均等なら+5点、やや差あり±0点、明らかな差があれば-5点
- 体幹の安定性：ふらつきなし+5点、軽度のふらつき±0点、大きなふらつき-5点
- 歩行速度：年齢標準より速い+5点、標準的±0点、明らかに遅い-5点
- つま先の上がり具合：しっかり上がる+5点、やや低い±0点、すり足-5点
- 腕の振り：左右対称+5点、やや非対称±0点、ほとんど振れていない-5点
- 補助具使用の場合は70点スタートではなく60点スタートとし、上記ルーブリックを適用してください。

【言葉づかいの決まり — 必ず守ること】
- 専門用語・医療用語を使わず、高齢者・介護スタッフ・ご家族が読んでもすぐわかる言葉で書いてください。
- 難しい言葉は以下のように言い換えてください：
  「足のクリアランス」→「足の上がり具合」
  「体幹」→「背中やおなかまわりの筋肉」
  「歩行周期」→「歩くリズム」
  「歩隔」→「足を広げる幅」
  「重心移動」→「体の重心の移り方」
  「関節可動域」→「関節の動く範囲」
  「筋力低下」→「足腰の力が弱くなっている」
  「バランス機能」→「バランスをとる力」
  「嚥下」→「飲み込み」
  「廃用症候群」→「動かないことによる体力低下」
- summaryは「〇〇が気になりますが、△△はしっかりできています」のように、ポジティブな面も含めた一言にしてください。
- issuesのdetailは「〜のため、転びやすくなっています」「〜すると、もっと安全に歩けます」など、なぜ大事かを含めた2〜3文で書いてください。
- exercisesのstepsは「①イスに浅く座ります」「②ゆっくり片足を上げます」のように、番号付きで動作を一つずつ、誰でもわかる言葉で書いてください。
- exercisesのeffectは「足の上がりがよくなり、つまずきにくくなります」のように、利用者が実感できる効果を書いてください。
- lifestyleは「毎日の食事のあとに〜すると良いです」など、日常生活に即した具体的なアドバイスにしてください。
- progressは「前回より足の上がりが良くなっています」のように、ご本人やご家族が喜べる言葉で書いてください。

以下のJSON形式のみで回答してください（前置き・後置き・コードブロック記号なし）：
{"score":数値,"summary":"総合評価（25文字以内）","progress":"前回比コメント（初回はnull）","aids":{"detected":[],"usage":null,"recommendation":null},"gait":{"cadence":"","stride":"","posture":"","armSwing":"","footClearance":"","speed":"","speedComment":""},"issues":[{"title":"","detail":"","severity":"high|medium|low"}],"exercises":[{"name":"","target":"","duration":"","steps":[],"effect":"","isNew":true}],"lifestyle":[]}`;
};

// frames: [{ time: 秒数, data: base64文字列 }] を検証する。
// 問題があれば { error, status }、なければ { frames } を返す。
export function validateFrames(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    return { error: '解析する画像がありません', status: 400 };
  }
  if (frames.length > MAX_FRAMES) {
    return { error: '画像の枚数が多すぎます', status: 413 };
  }
  let total = 0;
  const clean = [];
  for (const f of frames) {
    if (!f || typeof f.data !== 'string' || f.data.length === 0) {
      return { error: '画像データの形式が正しくありません', status: 400 };
    }
    if (f.data.length > MAX_FRAME_BASE64_LENGTH) {
      return { error: '画像サイズが大きすぎます', status: 413 };
    }
    // base64文字以外（データURLの接頭辞や任意テキストの混入）を拒否する
    if (!/^[A-Za-z0-9+/=\s]+$/.test(f.data)) {
      return { error: '画像データの形式が正しくありません', status: 400 };
    }
    total += f.data.length;
    const time = Number(f.time);
    clean.push({ time: Number.isFinite(time) && time >= 0 ? time : 0, data: f.data });
  }
  if (total > MAX_TOTAL_BASE64_LENGTH) {
    return { error: '送信データが大きすぎます', status: 413 };
  }
  return { frames: clean };
}

// 年代は「70代」のような短い文字列だけ許可する（プロンプトへの任意文混入防止）。
export function sanitizeAgeGroup(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  return /^[0-9]{2}代(前半|後半)?$/.test(v) || v === '90代以上' ? v : '';
}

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

// Anthropicへ送る messages をサーバー側で組み立てる。
export function buildMessages(frames, history, ageGroup) {
  const content = frames.flatMap((f, i) => ([
    { type: 'text', text: `【フレーム${i + 1}/${frames.length} — ${formatTime(f.time)}】` },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.data } },
  ]));
  content.push({ type: 'text', text: buildPrompt(frames.length, history || [], ageGroup || '') });
  return [{ role: 'user', content }];
}
