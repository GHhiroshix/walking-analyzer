import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// App.jsx 内の escapeHtml 定義をそのまま取り出して検証する
const src = readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
const m = src.match(/function escapeHtml\(v\) \{[\s\S]*?\n\}/);
assert.ok(m, "escapeHtml が見つかりません");
const escapeHtml = new Function(`${m[0]}; return escapeHtml;`)();

test("escapeHtml: HTMLタグ・引用符を無害化する", () => {
  assert.equal(
    escapeHtml(`<script>alert("x")</script>`),
    "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"
  );
  assert.equal(escapeHtml(`a & b 'c'`), "a &amp; b &#39;c&#39;");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(42), "42");
  assert.equal(escapeHtml("清水三枝"), "清水三枝");
});

test("印刷HTML: 利用者名・AI出力はエスケープ経由で差し込まれる", () => {
  // buildPrintHTML / 月次レポート印刷で生の ${patientName} 等が残っていないこと
  const htmlSrc = src.split("\n").filter(l => !l.includes("link.download")).join("\n");
  assert.ok(!htmlSrc.includes("${patientName}"), "patientName が未エスケープ");
  assert.ok(!htmlSrc.includes("${result.summary}"), "summary が未エスケープ");
  assert.ok(!htmlSrc.includes("${historyPatient.name}"), "月次レポートの氏名が未エスケープ");
  assert.ok(!htmlSrc.includes("${h.summary"), "月次レポートの要約が未エスケープ");
});
