// MediaPipe Pose Landmarker のランドマーク時系列から歩行指標を計算する純粋ロジック。
// 試作（walking-mediapipe-prototype/analyze_gait.py）のJS移植。
// 動画・画像はここでは扱わない（座標だけ）。ブラウザでもNodeテストでも動く。
//
// 入力フレーム: { t: 秒, landmarks: { nose:{x,y,v}, l_shoulder:{...}, ... } | null }
//   x,y は 0-1 正規化座標、v は visibility(0-1)。検出できなかったフレームは null。

// detectForVideo のタイムスタンプは、landmarker を使い回す限り
// 解析をまたいでも単調増加でなければならない。2本目の動画で時刻が0に戻ると
// "Packet timestamp mismatch" で全フレーム失敗するため、
// 最後に渡した値を覚えておき、次回はその続きから始める。
export function createDetectTimestampState() {
  return { last: -1 };
}

// 1回の解析分のタイムスタンプ生成器。開始位置を前回の続きにずらすことで、
// フレーム間隔はそのまま保たれる。
export function beginDetectSession(state) {
  const offset = state.last + 1;
  return {
    timestampFor(tSeconds) {
      const ts = Math.max(state.last + 1, offset + Math.round(tSeconds * 1000));
      state.last = ts;
      return ts;
    },
  };
}

export const LANDMARK_NAMES = [
  "nose", "l_shoulder", "r_shoulder", "l_elbow", "r_elbow", "l_wrist", "r_wrist",
  "l_hip", "r_hip", "l_knee", "r_knee", "l_ankle", "r_ankle", "l_heel", "r_heel",
  "l_foot", "r_foot",
];

// MediaPipe Pose 33点のうち使うもののインデックス
export const LANDMARK_INDEX = {
  nose: 0, l_shoulder: 11, r_shoulder: 12, l_elbow: 13, r_elbow: 14,
  l_wrist: 15, r_wrist: 16, l_hip: 23, r_hip: 24, l_knee: 25, r_knee: 26,
  l_ankle: 27, r_ankle: 28, l_heel: 29, r_heel: 30, l_foot: 31, r_foot: 32,
};

// MediaPipe の生ランドマーク配列（33点）を名前付きオブジェクトに変換する
export function landmarksToNamed(raw) {
  if (!raw || raw.length < 33) return null;
  const out = {};
  for (const [name, i] of Object.entries(LANDMARK_INDEX)) {
    const p = raw[i];
    if (!p) return null;
    out[name] = { x: p.x, y: p.y, v: p.visibility ?? 1 };
  }
  return out;
}

const round = (v, d = 1) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};
const percentile = (a, p) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const i = Math.min(s.length - 1, Math.max(0, Math.floor((p / 100) * s.length)));
  return s[i];
};
const sd = (a) => {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(mean(a.map((v) => (v - m) ** 2)));
};

export function smooth(x, win = 5) {
  if (x.length < win) return [...x];
  const half = Math.floor(win / 2);
  return x.map((_, i) => {
    let s = 0, n = 0;
    for (let j = i - half; j <= i + half; j++) {
      s += x[Math.min(x.length - 1, Math.max(0, j))];
      n++;
    }
    return s / n;
  });
}

export function angleDeg(a, b, c) {
  const v1 = [a[0] - b[0], a[1] - b[1]];
  const v2 = [c[0] - b[0], c[1] - b[1]];
  const n = Math.hypot(...v1) * Math.hypot(...v2);
  if (!n) return NaN;
  const cos = Math.min(1, Math.max(-1, (v1[0] * v2[0] + v1[1] * v2[1]) / n));
  return (Math.acos(cos) * 180) / Math.PI;
}

// 単純なピーク検出（試作と同じ方式）
export function findPeaks(x, minDist, minProm) {
  const peaks = [];
  for (let i = 1; i < x.length - 1; i++) {
    if (x[i] >= x[i - 1] && x[i] >= x[i + 1]) {
      const lo = Math.max(0, i - minDist);
      const hi = Math.min(x.length, i + minDist + 1);
      const leftMin = Math.min(...x.slice(lo, i + 1));
      const rightMin = Math.min(...x.slice(i, hi));
      if (x[i] - Math.max(leftMin, rightMin) >= minProm) {
        if (peaks.length && i - peaks[peaks.length - 1] < minDist) {
          if (x[i] > x[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i;
        } else {
          peaks.push(i);
        }
      }
    }
  }
  return peaks;
}

// 解剖学的にありえないフレーム（足首が股関節より上など）を除外する判定
export function isPlausible(lm) {
  if (!lm) return false;
  return (
    lm.l_ankle.y > lm.l_hip.y + 0.05 && lm.r_ankle.y > lm.r_hip.y + 0.05 &&
    lm.l_knee.y > lm.l_hip.y && lm.r_knee.y > lm.r_hip.y &&
    lm.l_shoulder.y < lm.l_hip.y && lm.r_shoulder.y < lm.r_hip.y &&
    lm.l_ankle.v > 0.5 && lm.r_ankle.v > 0.5
  );
}

// 頭から足先まで画面内に入っているか
export function isFullBody(lm) {
  if (!lm) return false;
  const xs = LANDMARK_NAMES.map((n) => lm[n].x);
  return (
    lm.nose.y > 0.01 && lm.nose.y < 0.6 &&
    lm.l_ankle.y < 0.99 && lm.r_ankle.y < 0.99 &&
    Math.min(...xs) > -0.02 && Math.max(...xs) < 1.02 &&
    lm.nose.v > 0.5
  );
}

// 品質ゲートのしきい値。撮影条件が悪い動画で作文のような数値を出さないため。
export const QUALITY_THRESHOLDS = {
  minDurationSec: 3,        // 動画の長さ
  minPlausibleFrames: 45,   // 使えるフレーム数（15fpsで3秒分）
  minPlausibleRate: 0.4,    // 全フレーム中、使えるフレームの割合
  minFullBodyRate: 0.5,     // 使えるフレーム中、全身が入っている割合
  minSteps: 4,              // 接地イベントから数えたステップ数
};

// フレーム列の品質を評価する。ok=false のときは解析を止めて撮り直し案内を出す。
export function assessQuality(frames, durationSec) {
  const total = frames.length;
  const detected = frames.filter((f) => f.landmarks);
  const plausible = detected.filter((f) => isPlausible(f.landmarks));
  const fullBody = plausible.filter((f) => isFullBody(f.landmarks));
  const quality = {
    totalFrames: total,
    detectedFrames: detected.length,
    detectionRate: total ? round(detected.length / total, 3) : 0,
    plausibleFrames: plausible.length,
    plausibleRate: total ? round(plausible.length / total, 3) : 0,
    fullBodyRate: plausible.length ? round(fullBody.length / plausible.length, 3) : 0,
    durationSec: round(durationSec, 1),
  };
  const reasons = [];
  if (durationSec < QUALITY_THRESHOLDS.minDurationSec) {
    reasons.push("動画が短すぎます。歩いている様子を5秒以上撮ってください。");
  }
  if (plausible.length < QUALITY_THRESHOLDS.minPlausibleFrames || quality.plausibleRate < QUALITY_THRESHOLDS.minPlausibleRate) {
    reasons.push("骨格を安定して検出できませんでした。明るい場所で、真横から、全身が入るように撮り直してください。手すりや歩行器で脚が隠れると検出が難しくなります。");
  }
  if (plausible.length && quality.fullBodyRate < QUALITY_THRESHOLDS.minFullBodyRate) {
    reasons.push("頭や足先が画面からはみ出している時間が長いようです。少し離れて、頭から足先まで全身が入るように撮り直してください。");
  }
  quality.ok = reasons.length === 0;
  quality.reasons = reasons;
  return quality;
}

// ランドマーク時系列から歩行指標を計算する。
// width/height は動画のピクセル寸法（角度計算の歪み防止に使う）。
export function computeGaitMetrics(frames, { width = 640, height = 480 } = {}) {
  const det = frames.filter((f) => isPlausible(f.landmarks));
  if (det.length < 10) return null;
  const times = det.map((f) => f.t);
  // サンプリング間隔は全フレーム（検出失敗含む）から求める。
  // 使えるフレームだけで求めると間隔が広く見え、接地検出の最小間隔がずれる。
  const allSpan = frames[frames.length - 1].t - frames[0].t;
  const fps = allSpan > 0 ? (frames.length - 1) / allSpan : 15;
  const pt = (name) => det.map((f) => [f.landmarks[name].x * width, f.landmarks[name].y * height]);
  const hipC = det.map((_, i) => {
    const l = pt("l_hip")[i], r = pt("r_hip")[i];
    return [(l[0] + r[0]) / 2, (l[1] + r[1]) / 2];
  });
  const shoC = det.map((_, i) => {
    const l = pt("l_shoulder")[i], r = pt("r_shoulder")[i];
    return [(l[0] + r[0]) / 2, (l[1] + r[1]) / 2];
  });

  // 脚長（股関節-足首距離の90パーセンタイル）を相対値の基準にする
  const legRef = mean(["l", "r"].map((side) => {
    const hip = pt(`${side}_hip`), ankle = pt(`${side}_ankle`);
    return percentile(hip.map((h, i) => Math.hypot(h[0] - ankle[i][0], h[1] - ankle[i][1])), 90);
  }));
  if (!legRef) return null;

  // 進行方向: つま先はかかとより進行方向にある（中央値で判定）
  const toeAhead = median(det.flatMap((f) => [
    f.landmarks.l_foot.x - f.landmarks.l_heel.x,
    f.landmarks.r_foot.x - f.landmarks.r_heel.x,
  ]));
  const dir = toeAhead >= 0 ? 1 : -1; // +1: 画面右へ、-1: 画面左へ

  // 接地イベント: かかとの前方位置（股関節中心基準）のピーク
  const events = {};
  for (const side of ["l", "r"]) {
    const heel = pt(`${side}_heel`);
    const fwd = smooth(heel.map((h, i) => (dir * (h[0] - hipC[i][0])) / legRef), 5);
    const peaks = findPeaks(fwd, Math.max(3, Math.round(fps * 0.35)), 0.08);
    events[side] = peaks.map((p) => times[p]);
  }
  const allEvents = [
    ...events.l.map((e) => [e, "L"]),
    ...events.r.map((e) => [e, "R"]),
  ].sort((a, b) => a[0] - b[0]);

  const steps = [];
  for (let i = 0; i < allEvents.length - 1; i++) {
    const dt = allEvents[i + 1][0] - allEvents[i][0];
    if (dt > 0.25 && dt < 1.5 && allEvents[i][1] !== allEvents[i + 1][1]) {
      steps.push([dt, allEvents[i][1]]);
    }
  }

  const metrics = {
    fps: round(fps, 1),
    analyzedFrames: det.length,
    direction: dir > 0 ? "right" : "left",
    stepCount: steps.length,
    heelStrikes: { l: events.l.map((e) => round(e, 2)), r: events.r.map((e) => round(e, 2)) },
  };

  if (steps.length) {
    const stepTimes = steps.map(([s]) => s);
    metrics.cadenceStepsPerMin = round(60 / mean(stepTimes), 1);
    metrics.stepTimeSec = { mean: round(mean(stepTimes), 3), sd: round(sd(stepTimes), 3) };
    for (const side of ["L", "R"]) {
      const vals = steps.filter(([, s]) => s === side).map(([v]) => v);
      if (vals.length) metrics[`stepTimeAfter${side}Sec`] = round(mean(vals), 3);
    }
    if (metrics.stepTimeAfterLSec && metrics.stepTimeAfterRSec) {
      metrics.stepTimeSymmetryRatio = round(
        Math.min(metrics.stepTimeAfterLSec, metrics.stepTimeAfterRSec) /
        Math.max(metrics.stepTimeAfterLSec, metrics.stepTimeAfterRSec), 3);
    }
  }
  for (const side of ["l", "r"]) {
    const ev = events[side];
    const strides = [];
    for (let i = 0; i < ev.length - 1; i++) {
      const d = ev[i + 1] - ev[i];
      if (d > 0.5 && d < 3) strides.push(d);
    }
    if (strides.length) metrics[`gaitCycle${side.toUpperCase()}Sec`] = round(mean(strides), 3);
  }

  // 関節角度
  for (const side of ["l", "r"]) {
    const hip = pt(`${side}_hip`), knee = pt(`${side}_knee`), ankle = pt(`${side}_ankle`), sho = pt(`${side}_shoulder`);
    const kneeFlex = smooth(det.map((_, i) => 180 - angleDeg(hip[i], knee[i], ankle[i])), 5);
    const hipAng = smooth(det.map((_, i) => angleDeg(sho[i], hip[i], knee[i])), 5);
    const S = side.toUpperCase();
    metrics[`kneeFlexion${S}Deg`] = {
      min: round(percentile(kneeFlex, 5), 1),
      max: round(percentile(kneeFlex, 95), 1),
      range: round(percentile(kneeFlex, 95) - percentile(kneeFlex, 5), 1),
    };
    metrics[`hipAngle${S}Deg`] = {
      min: round(percentile(hipAng, 5), 1),
      max: round(percentile(hipAng, 95), 1),
      range: round(percentile(hipAng, 95) - percentile(hipAng, 5), 1),
    };
    // 足の上がり具合（足首の最高到達点、脚長比）
    const ay = ankle.map((a) => a[1]);
    metrics[`ankleClearance${S}LegRatio`] = round((percentile(ay, 95) - percentile(ay, 5)) / legRef, 3);
    // 腕振り（手首の前後移動範囲、脚長比）
    const wrist = pt(`${side}_wrist`), shoulder = pt(`${side}_shoulder`);
    const rel = smooth(wrist.map((w, i) => (dir * (w[0] - shoulder[i][0])) / legRef), 5);
    metrics[`armSwing${S}LegRatio`] = round(percentile(rel, 95) - percentile(rel, 5), 3);
  }

  // 体幹傾斜（前傾を正）
  const trunk = smooth(det.map((_, i) => {
    const dx = dir * (shoC[i][0] - hipC[i][0]);
    const dy = hipC[i][1] - shoC[i][1];
    return (Math.atan2(dx, dy) * 180) / Math.PI;
  }), 5);
  metrics.trunkLeanDeg = {
    mean: round(mean(trunk), 1),
    p5: round(percentile(trunk, 5), 1),
    p95: round(percentile(trunk, 95), 1),
  };

  // 股関節中心の上下動（脚長比）
  const hipY = smooth(hipC.map((h) => h[1] / legRef), 5);
  metrics.hipVerticalOscillationLegRatio = round(percentile(hipY, 95) - percentile(hipY, 5), 3);

  // 接地時の両かかと間距離（脚長比）= 相対ステップ長
  const relSteps = allEvents.map(([e]) => {
    let best = 0, bestD = Infinity;
    times.forEach((t, i) => { const d = Math.abs(t - e); if (d < bestD) { bestD = d; best = i; } });
    return Math.abs(pt("l_heel")[best][0] - pt("r_heel")[best][0]) / legRef;
  });
  if (relSteps.length) metrics.relativeStepLengthLegRatio = round(median(relSteps), 3);

  return metrics;
}

// ── ルールベースの文章化 ─────────────────────────────────────────────
// 指標から定型文で結果を組み立てる。数値は実測値だけを使い、
// 歩行速度（m/s）は距離基準がないため出さない。
const EXERCISES = {
  cadence: {
    name: "その場足踏み", target: "歩くリズム", duration: "1分×2セット",
    steps: ["①イスの背もたれにつかまって立ちます", "②背筋を伸ばして、その場で足踏みをします", "③1分続けたら、少し休んで繰り返します"],
    effect: "歩くリズムが整い、足が前に出やすくなります。",
  },
  symmetry: {
    name: "片足立ちバランス", target: "左右のバランス", duration: "左右30秒×2セット",
    steps: ["①イスや手すりにつかまって立ちます", "②片足を少しだけ浮かせます", "③30秒保ったら、反対の足も行います"],
    effect: "左右のバランスが整い、ふらつきにくくなります。",
  },
  knee: {
    name: "座って膝伸ばし", target: "太ももの力", duration: "左右10回×2セット",
    steps: ["①イスに浅く座ります", "②片足の膝をゆっくり伸ばします", "③ゆっくり戻して、反対の足も行います"],
    effect: "太ももの力がつき、足の上がりがよくなります。",
  },
  trunk: {
    name: "背筋伸ばし", target: "背中やおなかまわりの筋肉", duration: "10回×2セット",
    steps: ["①イスに座って背筋を伸ばします", "②両手を頭の後ろで組みます", "③息を吐きながら、ゆっくり上体を起こします"],
    effect: "姿勢が安定し、前かがみになりにくくなります。",
  },
  clearance: {
    name: "つま先上げ下げ", target: "足首まわり", duration: "20回×2セット",
    steps: ["①イスに座って足を床につけます", "②かかとをつけたまま、つま先を上げます", "③ゆっくり下ろして繰り返します"],
    effect: "足の上がりがよくなり、つまずきにくくなります。",
  },
  armSwing: {
    name: "腕振り歩き", target: "腕の振り", duration: "1分×2セット",
    steps: ["①安全な場所で、ゆっくり歩きます", "②腕を前後に大きく振ることを意識します", "③無理のない範囲で1分続けます"],
    effect: "腕の振りが歩くリズムを助け、安定しやすくなります。",
  },
};

export function buildRuleBasedResult(metrics, quality, history = []) {
  const issues = [];
  const exerciseKeys = [];
  let score = 70;
  const notes = [];

  const cad = metrics.cadenceStepsPerMin;
  if (cad != null) {
    if (cad >= 100) { score += 5; notes.push(`歩くリズムは1分間に${Math.round(cad)}歩と、しっかりしたペースです`); }
    else if (cad >= 80) { notes.push(`歩くリズムは1分間に${Math.round(cad)}歩です`); }
    else {
      score -= 5;
      issues.push({ title: "歩くリズムがゆっくりです", detail: `1分間に${Math.round(cad)}歩と、歩くリズムがゆっくりです。足腰の力が弱くなっているサインのことがあるため、無理のない範囲で足踏みなどの運動を続けると、もっと安全に歩けます。`, severity: cad < 60 ? "high" : "medium" });
      exerciseKeys.push("cadence");
    }
  }

  const sym = metrics.stepTimeSymmetryRatio;
  if (sym != null) {
    if (sym >= 0.9) { score += 5; notes.push("左右のステップの時間はほぼ均等です"); }
    else if (sym >= 0.8) { notes.push("左右のステップの時間に少し差があります"); }
    else {
      score -= 5;
      issues.push({ title: "左右の歩き方に差があります", detail: `左右のステップ時間の比が${sym.toFixed(2)}と、左右差が目立ちます。片側に負担がかかりやすく、転びやすくなっていることがあります。左右のバランスを整える運動がおすすめです。なお、カメラに近い側と遠い側でも差が出ることがあります。`, severity: "medium" });
      exerciseKeys.push("symmetry");
    }
  }

  const kneeRange = mean([metrics.kneeFlexionLDeg?.range, metrics.kneeFlexionRDeg?.range].filter((v) => v != null));
  if (kneeRange != null) {
    if (kneeRange >= 35) { score += 5; notes.push("膝の曲がり具合はしっかりしています"); }
    else if (kneeRange < 20) {
      score -= 5;
      issues.push({ title: "膝の動きが小さめです", detail: `膝の曲がる範囲が平均${Math.round(kneeRange)}度と小さめです。足が上がりにくくなり、つまずきやすくなっていることがあります。太ももの力をつける運動を続けると、足の上がりがよくなります。`, severity: "medium" });
      exerciseKeys.push("knee");
    }
  }

  const lean = metrics.trunkLeanDeg?.mean;
  if (lean != null) {
    if (lean >= -5 && lean <= 10) { score += 5; notes.push("姿勢は安定しています"); }
    else if (lean > 15) {
      score -= 5;
      issues.push({ title: "前かがみ気味です", detail: `上体の傾きが平均${Math.round(lean)}度と、前かがみ気味です。体の重心が前に寄り、転びやすくなっていることがあります。背筋を伸ばす運動で姿勢を整えると、もっと安全に歩けます。`, severity: "medium" });
      exerciseKeys.push("trunk");
    } else if (lean < -10) {
      issues.push({ title: "後ろに反り気味です", detail: `上体の傾きが平均${Math.round(lean)}度と、後ろに反り気味です。バランスをとる力が弱くなっていることがあるため、姿勢を意識した運動がおすすめです。`, severity: "low" });
      exerciseKeys.push("trunk");
    }
  }

  const clearance = mean([metrics.ankleClearanceLLegRatio, metrics.ankleClearanceRLegRatio].filter((v) => v != null));
  if (clearance != null && clearance < 0.08) {
    score -= 5;
    issues.push({ title: "足の上がりが低めです", detail: "足の上がり具合が低めで、すり足気味です。段差や敷物につまずきやすくなっていることがあります。足首まわりの運動を続けると、つまずきにくくなります。", severity: "medium" });
    exerciseKeys.push("clearance");
  }

  const arm = mean([metrics.armSwingLLegRatio, metrics.armSwingRLegRatio].filter((v) => v != null));
  if (arm != null && arm < 0.15) {
    issues.push({ title: "腕の振りが小さめです", detail: "腕の振りが小さめです。腕の振りは歩くリズムを助けるため、意識して振ると安定しやすくなります。補助具を使っている場合は無理に振らなくて大丈夫です。", severity: "low" });
    exerciseKeys.push("armSwing");
  }

  if (!issues.length) {
    issues.push({ title: "大きな課題は見られません", detail: "今回の測定では、目立った課題は見られませんでした。今の歩き方を保つために、毎日の散歩や体操を続けてください。", severity: "low" });
  }
  const exercises = [...new Set(exerciseKeys)].slice(0, 3).map((k) => ({ ...EXERCISES[k], isNew: true }));
  if (!exercises.length) exercises.push({ ...EXERCISES.cadence, isNew: true });

  score = Math.max(0, Math.min(100, Math.round(score)));
  const summary = issues[0].severity === "low" && notes.length
    ? "歩き方は安定しています"
    : `${issues[0].title}が気になります`;

  let progress = null;
  const prev = (history || []).find((h) => h && typeof h.score === "number");
  if (prev) {
    const d = score - prev.score;
    progress = d > 0
      ? `前回よりスコアが${d}点上がっています。この調子で続けましょう。`
      : d < 0
        ? `前回よりスコアが${-d}点下がっています。撮影条件の違いでも変わるため、次回も同じ条件で撮って比べてみてください。`
        : "前回と同じスコアです。安定して歩けています。";
  }

  const fmt = (v, unit) => (v == null ? "測定できませんでした" : `${v}${unit}`);
  return {
    score,
    summary,
    progress,
    method: "mediapipe",
    measured: metrics,
    quality,
    aids: {
      detected: [],
      usage: "骨格解析では補助具・手すりの有無を判定していません。使っている場合は記録に残してください。",
      recommendation: null,
    },
    gait: {
      cadence: cad != null ? `1分間に${Math.round(cad)}歩${cad >= 100 ? "（しっかりしたペース）" : cad >= 80 ? "" : "（ややゆっくり）"}` : "測定できませんでした",
      stride: metrics.relativeStepLengthLegRatio != null ? `脚の長さの${metrics.relativeStepLengthLegRatio.toFixed(2)}倍${metrics.relativeStepLengthLegRatio >= 0.55 ? "（十分な歩幅）" : metrics.relativeStepLengthLegRatio < 0.4 ? "（小さい歩幅）" : ""}` : "測定できませんでした",
      posture: lean != null ? `上体の傾き 平均${Math.round(lean)}度${lean > 15 ? "（前かがみ気味）" : lean >= -5 && lean <= 10 ? "（安定）" : ""}` : "測定できませんでした",
      armSwing: arm != null ? `腕の振り幅 脚の長さの${arm.toFixed(2)}倍${arm < 0.15 ? "（やや小さい）" : ""}` : "測定できませんでした",
      footClearance: clearance != null ? `足の上がり 脚の長さの${clearance.toFixed(2)}倍${clearance < 0.08 ? "（低め・擦る傾向）" : ""}` : "測定できませんでした",
      speed: "測定不可",
      speedComment: "歩行速度（m/秒）は、距離の基準（床の目印の間隔など）がない動画からは測れないため、表示していません。代わりに、歩くリズム（1分間の歩数）と歩幅の相対値を実測しています。",
    },
    issues,
    exercises,
    lifestyle: [
      "毎日の食事のあとに、家の中で少し歩くと良いです。",
      "次回も同じ場所・同じ向きで撮ると、変化が比べやすくなります。",
    ],
    notes,
  };
}
