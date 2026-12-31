// ブラウザ内で MediaPipe Pose Landmarker（Fullモデル）を動かし、
// 動画から骨格ランドマークの時系列を取り出す。
// 動画・画像はサーバーに送らない。初回だけモデルとWASMをCDNから読み込む。
import { landmarksToNamed, createDetectTimestampState, beginDetectSession } from "./gaitMetrics.mjs";

// package.json の @mediapipe/tasks-vision とバージョンを合わせる
const TASKS_VISION_VERSION = "1.5.0";
const WASM_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${TASKS_VISION_VERSION}/wasm`;
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task";

let landmarkerPromise = null;

// landmarker を使い回すので、タイムスタンプの続きも解析をまたいで保持する
const detectTimestampState = createDetectTimestampState();

async function createLandmarker() {
  const { FilesetResolver, PoseLandmarker } = await import("@mediapipe/tasks-vision");
  const vision = await FilesetResolver.forVisionTasks(WASM_URL);
  const options = (delegate) => ({
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: "VIDEO",
    numPoses: 1,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  try {
    return await PoseLandmarker.createFromOptions(vision, options("GPU"));
  } catch {
    // GPUが使えない端末ではCPUで動かす
    return PoseLandmarker.createFromOptions(vision, options("CPU"));
  }
}

export function loadPoseLandmarker() {
  if (!landmarkerPromise) {
    landmarkerPromise = createLandmarker().catch((e) => {
      landmarkerPromise = null; // 次回再試行できるようにする
      throw e;
    });
  }
  return landmarkerPromise;
}

function seekTo(video, t) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    video.onseeked = () => { clearTimeout(timer); video.onseeked = null; resolve(); };
    video.currentTime = t;
  });
}

// 動画を一定間隔でシークしながら骨格を検出する。
// tapX（0-1）が指定されたら、その人物を中心に横40%を切り出して検出し、
// 座標は元の動画全体の座標に戻す（複数人が映る場合の対象指定）。
// 戻り値: { frames: [{t, landmarks}], width, height, duration, thumbnails }
// 同じ landmarker を使う解析が重なるとタイムスタンプが混ざるため、直列に実行する
let analysisQueue = Promise.resolve();

export function analyzeVideoPose(videoUrl, options = {}) {
  const run = () => analyzeVideoPoseInner(videoUrl, options);
  const result = analysisQueue.then(run, run);
  analysisQueue = result.catch(() => {});
  return result;
}

async function analyzeVideoPoseInner(videoUrl, { tapX = null, onProgress = () => {} } = {}) {
  const landmarker = await loadPoseLandmarker();
  const vid = document.createElement("video");
  vid.muted = true;
  vid.playsInline = true;
  vid.preload = "auto";
  vid.style.cssText = "position:fixed;opacity:0;pointer-events:none;width:1px;height:1px;top:-9999px";
  document.body.appendChild(vid);
  try {
    vid.src = videoUrl;
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("動画の読み込みに時間がかかっています")), 20000);
      vid.onloadedmetadata = () => { clearTimeout(timer); res(); };
      vid.onerror = () => { clearTimeout(timer); rej(new Error("動画を読み込めませんでした")); };
      vid.load();
    });
    const duration = vid.duration;
    if (!duration || !isFinite(duration) || duration <= 0) throw new Error("動画の長さを取得できません");
    const vw = vid.videoWidth || 640;
    const vh = vid.videoHeight || 480;

    // 15fps相当でサンプリング（長すぎる動画は間隔を広げて最大900フレーム）
    const interval = Math.max(1 / 15, duration / 900);
    const count = Math.max(2, Math.floor(duration / interval));

    // 切り出し範囲（タップ指定時）
    let cropX = 0, cropW = vw;
    if (tapX !== null && tapX !== undefined) {
      cropW = Math.round(vw * 0.4);
      cropX = Math.max(0, Math.min(vw - cropW, Math.round(vw * tapX - cropW / 2)));
    }
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 640 / cropW);
    canvas.width = Math.round(cropW * scale);
    canvas.height = Math.round(vh * scale);
    const ctx = canvas.getContext("2d");

    const frames = [];
    let detectErrors = 0; let lastDetectError = null;
    const thumbnails = [];
    const session = beginDetectSession(detectTimestampState);
    for (let i = 0; i < count; i++) {
      const t = Math.min(duration - 0.01, i * interval);
      await seekTo(vid, t);
      ctx.drawImage(vid, cropX, 0, cropW, vh, 0, 0, canvas.width, canvas.height);
      // 前回の解析の続きの時刻を渡す（0に戻すとMediaPipeがエラーになる）
      const ts = session.timestampFor(t);
      let landmarks = null;
      try {
        const result = landmarker.detectForVideo(canvas, ts);
        if (result.landmarks && result.landmarks.length > 0) {
          landmarks = landmarksToNamed(result.landmarks[0]);
          if (landmarks && cropW !== vw) {
            // 切り出し座標を動画全体の座標に戻す
            for (const p of Object.values(landmarks)) {
              p.x = (cropX + p.x * cropW) / vw;
            }
          }
        }
      } catch (e) {
        landmarks = null; // 1フレームの失敗で全体を止めない
        detectErrors++; lastDetectError = e;
      }
      frames.push({ t, landmarks });
      if (thumbnails.length < 6 && i % Math.ceil(count / 6) === 0) {
        thumbnails.push({ time: t, b64: canvas.toDataURL("image/jpeg", 0.6).split(",")[1] });
      }
      onProgress(Math.round(((i + 1) / count) * 100));
    }
    if (detectErrors === count && count > 0) {
      // 英語の詳細はコンソールへ。画面には短い日本語だけ出す
      console.error("骨格検出が全フレームで失敗しました", lastDetectError);
      throw new Error("骨格を検出できませんでした。別の動画でお試しください。");
    }
    return { frames, width: vw, height: vh, duration, thumbnails };
  } finally {
    vid.src = "";
    document.body.removeChild(vid);
  }
}
