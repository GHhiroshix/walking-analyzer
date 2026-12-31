import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
  LANDMARK_NAMES, assessQuality, computeGaitMetrics, buildRuleBasedResult,
  createDetectTimestampState, beginDetectSession,
} from "../src/gaitMetrics.mjs";

// 横向き歩行の合成ランドマーク（右方向へ歩く想定、15fps・10秒）
function syntheticFrames({ seconds = 10, fps = 15, stepHz = 1 } = {}) {
  const frames = [];
  for (let i = 0; i < seconds * fps; i++) {
    const t = i / fps;
    const phase = 2 * Math.PI * stepHz * t; // 1歩=1周期として左右を半周期ずらす
    const swingL = Math.sin(phase);
    const swingR = Math.sin(phase + Math.PI);
    const lm = (x, y) => ({ x, y, v: 0.99 });
    frames.push({
      t,
      landmarks: {
        nose: lm(0.52, 0.08),
        l_shoulder: lm(0.5, 0.18), r_shoulder: lm(0.5, 0.18),
        l_elbow: lm(0.5 - 0.04 * swingL, 0.32), r_elbow: lm(0.5 - 0.04 * swingR, 0.32),
        l_wrist: lm(0.5 - 0.08 * swingL, 0.46), r_wrist: lm(0.5 - 0.08 * swingR, 0.46),
        l_hip: lm(0.5, 0.45), r_hip: lm(0.5, 0.45),
        l_knee: lm(0.5 + 0.07 * swingL, 0.68), r_knee: lm(0.5 + 0.07 * swingR, 0.68),
        l_ankle: lm(0.5 + 0.12 * swingL, 0.9 - 0.04 * Math.max(0, Math.cos(phase))),
        r_ankle: lm(0.5 + 0.12 * swingR, 0.9 - 0.04 * Math.max(0, -Math.cos(phase))),
        l_heel: lm(0.5 + 0.12 * swingL - 0.015, 0.92),
        r_heel: lm(0.5 + 0.12 * swingR - 0.015, 0.92),
        l_foot: lm(0.5 + 0.12 * swingL + 0.03, 0.93),
        r_foot: lm(0.5 + 0.12 * swingR + 0.03, 0.93),
      },
    });
  }
  return frames;
}

test("computeGaitMetrics: 合成歩行でケイデンス・周期・対称性が取れる", () => {
  const frames = syntheticFrames({ stepHz: 1 }); // 左右合わせて毎秒2歩 = 120歩/分
  const m = computeGaitMetrics(frames, { width: 640, height: 480 });
  assert.ok(m);
  assert.equal(m.direction, "right");
  assert.ok(Math.abs(m.cadenceStepsPerMin - 120) < 15, `cadence=${m.cadenceStepsPerMin}`);
  assert.ok(m.stepTimeSymmetryRatio > 0.8, `sym=${m.stepTimeSymmetryRatio}`);
  assert.ok(m.kneeFlexionLDeg.range > 0);
  assert.ok(m.relativeStepLengthLegRatio > 0);
  assert.ok(m.stepCount >= 8);
});

test("assessQuality: 良い合成動画は通り、検出なし・短い動画は止まる", () => {
  assert.equal(assessQuality(syntheticFrames(), 10).ok, true);
  const none = syntheticFrames().map((f) => ({ t: f.t, landmarks: null }));
  const q = assessQuality(none, 10);
  assert.equal(q.ok, false);
  assert.ok(q.reasons.length > 0);
  assert.equal(assessQuality(syntheticFrames({ seconds: 2 }), 2).ok, false);
});

test("buildRuleBasedResult: 既存結果の形を保ち、速度は測定不可と正直に出す", () => {
  const frames = syntheticFrames();
  const m = computeGaitMetrics(frames, { width: 640, height: 480 });
  const r = buildRuleBasedResult(m, assessQuality(frames, 10), []);
  assert.equal(r.method, "mediapipe");
  assert.ok(typeof r.score === "number" && r.score >= 0 && r.score <= 100);
  assert.ok(r.summary && r.gait.cadence && r.issues.length && r.exercises.length && r.lifestyle.length);
  assert.equal(r.gait.speed, "測定不可");
  assert.match(r.gait.speedComment, /距離の基準/);
  assert.ok(!JSON.stringify(r).includes("m/秒の速度は")); // 作文の速度値を出さない
});

test("buildRuleBasedResult: 遅いケイデンスでは課題と体操が出る", () => {
  const frames = syntheticFrames({ stepHz: 0.5 }); // 60歩/分
  const m = computeGaitMetrics(frames, { width: 640, height: 480 });
  const r = buildRuleBasedResult(m, assessQuality(frames, 10), [{ score: 80 }]);
  assert.ok(r.issues.some((i) => i.title.includes("リズム")));
  assert.ok(r.progress);
});

// 試作の実ランドマーク（あれば）で、Python試作の指標と大きくずれないことを確認
const csvPath = new URL("../../walking-mediapipe-prototype/results/landmarks.csv", import.meta.url);
test("試作CSV: 1.0m/s区間のケイデンスが試作結果（124.4）と近い", { skip: !existsSync(csvPath) }, () => {
  const lines = readFileSync(csvPath, "utf8").trim().split("\n");
  const head = lines[0].split(",");
  const frames = lines.slice(1).map((l) => {
    const c = l.split(",");
    const o = {};
    head.forEach((h, i) => (o[h] = c[i]));
    if (o.detected !== "1") return { t: +o.time_s, landmarks: null };
    const lm = {};
    for (const n of LANDMARK_NAMES) lm[n] = { x: +o[`${n}_x`], y: +o[`${n}_y`], v: +o[`${n}_v`] };
    return { t: +o.time_s, landmarks: lm };
  }).filter((f) => f.t >= 8 && f.t <= 28);
  const m = computeGaitMetrics(frames, { width: 640, height: 480 });
  assert.ok(Math.abs(m.cadenceStepsPerMin - 124.4) < 10, `cadence=${m.cadenceStepsPerMin}`);
  assert.ok(Math.abs(m.trunkLeanDeg.mean - -5.7) < 2, `lean=${m.trunkLeanDeg.mean}`);
  assert.ok(Math.abs(m.relativeStepLengthLegRatio - 0.61) < 0.1);
});

// 2本目の動画でも detectForVideo のタイムスタンプが単調増加すること
// （0に戻ると MediaPipe が "Packet timestamp mismatch" で全滅する）
test("detectタイムスタンプ: 解析をまたいでも単調増加し、間隔が保たれる", () => {
  const state = createDetectTimestampState();
  const first = beginDetectSession(state);
  const a = [0, 1 / 15, 2 / 15, 4.933].map((t) => first.timestampFor(t));
  const second = beginDetectSession(state);
  const b = [0, 1 / 15, 2 / 15].map((t) => second.timestampFor(t));
  const all = [...a, ...b];
  for (let i = 1; i < all.length; i++) assert.ok(all[i] > all[i - 1], `${all[i - 1]} -> ${all[i]}`);
  // 2本目でもフレーム間隔（約67ms）が潰れていない
  assert.equal(b[1] - b[0], Math.round(1000 / 15));
  assert.equal(b[2] - b[1], Math.round(2000 / 15) - Math.round(1000 / 15));
});
