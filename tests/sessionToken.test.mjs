import { test } from "node:test";
import assert from "node:assert/strict";
import {
  tokenExpiresSoon,
  isAuthErrorResponse,
  getFreshAccessToken,
  postJsonWithAuthRetry,
} from "../src/sessionToken.mjs";

const NOW = 1_800_000_000_000; // ms
const sessionExpiringIn = (seconds, token = "tok") => ({
  access_token: token,
  expires_at: NOW / 1000 + seconds,
});

test("期限に余裕があれば更新対象にしない", () => {
  assert.equal(tokenExpiresSoon(sessionExpiringIn(3600), NOW), false);
});

test("期限まで2分以内・期限切れは更新対象", () => {
  assert.equal(tokenExpiresSoon(sessionExpiringIn(60), NOW), true);
  assert.equal(tokenExpiresSoon(sessionExpiringIn(-10), NOW), true);
  assert.equal(tokenExpiresSoon(null, NOW), true);
});

test("ログイン無効の応答だけを認証エラーとみなす", () => {
  assert.equal(isAuthErrorResponse(401, { error: "ログイン情報が無効です" }), true);
  assert.equal(isAuthErrorResponse(403, { error: "ログイン情報が無効です。再度ログインしてください。" }), true);
  assert.equal(isAuthErrorResponse(403, { error: "施設の承認が完了していないため、解析できません。" }), false);
  assert.equal(isAuthErrorResponse(500, { error: "解析に失敗しました" }), false);
});

function fakeAuth({ session, refreshedSession, refreshError = null }) {
  const calls = { getSession: 0, refreshSession: 0 };
  return {
    calls,
    async getSession() {
      calls.getSession++;
      return { data: { session } };
    },
    async refreshSession() {
      calls.refreshSession++;
      return refreshError
        ? { data: { session: null }, error: refreshError }
        : { data: { session: refreshedSession }, error: null };
    },
  };
}

test("期限に余裕があれば更新せず今のトークンを返す", async () => {
  const auth = fakeAuth({ session: sessionExpiringIn(3600, "current") });
  assert.equal(await getFreshAccessToken(auth, { nowMs: NOW }), "current");
  assert.equal(auth.calls.refreshSession, 0);
});

test("期限が近ければ更新して新しいトークンを返す", async () => {
  const auth = fakeAuth({
    session: sessionExpiringIn(30, "old"),
    refreshedSession: sessionExpiringIn(3600, "new"),
  });
  assert.equal(await getFreshAccessToken(auth, { nowMs: NOW }), "new");
  assert.equal(auth.calls.refreshSession, 1);
});

test("期限切れで更新も失敗したら null（再ログインが必要）", async () => {
  const auth = fakeAuth({
    session: sessionExpiringIn(-60, "old"),
    refreshError: new Error("invalid refresh token"),
  });
  assert.equal(await getFreshAccessToken(auth, { nowMs: NOW }), null);
});

test("期限内だが更新に失敗したら今のトークンを返す", async () => {
  const auth = fakeAuth({
    session: sessionExpiringIn(60, "current"),
    refreshError: new Error("network"),
  });
  assert.equal(await getFreshAccessToken(auth, { nowMs: NOW }), "current");
});

function fakeFetch(responses) {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push(options.headers.Authorization);
    const r = responses[Math.min(seen.length - 1, responses.length - 1)];
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.data };
  };
  return { fetchImpl, seen };
}

test("ログイン無効が返ったら更新して1回だけ再試行する", async () => {
  const auth = fakeAuth({
    session: sessionExpiringIn(3600, "old"),
    refreshedSession: sessionExpiringIn(3600, "new"),
  });
  const { fetchImpl, seen } = fakeFetch([
    { status: 401, data: { error: "ログイン情報が無効です。再度ログインしてください。" } },
    { status: 200, data: { ok: true } },
  ]);
  const result = await postJsonWithAuthRetry(auth, fetchImpl, "/api/analyze", { action: "check" });
  assert.equal(result.ok, true);
  assert.deepEqual(seen, ["Bearer old", "Bearer new"]);
});

test("更新しても同じトークンなら再試行しない", async () => {
  const auth = fakeAuth({
    session: sessionExpiringIn(3600, "same"),
    refreshedSession: sessionExpiringIn(3600, "same"),
  });
  const { fetchImpl, seen } = fakeFetch([
    { status: 401, data: { error: "ログイン情報が無効です" } },
  ]);
  const result = await postJsonWithAuthRetry(auth, fetchImpl, "/api/analyze", { action: "check" });
  assert.equal(result.status, 401);
  assert.equal(seen.length, 1);
});

test("承認待ちなどの403では再試行しない", async () => {
  const auth = fakeAuth({
    session: sessionExpiringIn(3600, "tok"),
    refreshedSession: sessionExpiringIn(3600, "new"),
  });
  const { fetchImpl, seen } = fakeFetch([
    { status: 403, data: { error: "施設の承認が完了していないため、解析できません。" } },
  ]);
  const result = await postJsonWithAuthRetry(auth, fetchImpl, "/api/analyze", { action: "check" });
  assert.equal(result.status, 403);
  assert.equal(seen.length, 1);
  assert.equal(auth.calls.refreshSession, 0);
});
