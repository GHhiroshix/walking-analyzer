import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// App.jsx 内の formatDate / formatMeasureLabel 定義をそのまま取り出して検証する
const src = readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
function extract(name) {
  const m = src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
  assert.ok(m, `${name} が見つかりません`);
  return new Function(`${m[0]}; return ${name};`)();
}
const formatDate = extract("formatDate");
const formatMeasureLabel = extract("formatMeasureLabel");

test("formatDate: 未設定・不正な日付で NaN を出さない", () => {
  assert.equal(formatDate(undefined), "");
  assert.equal(formatDate(null), "");
  assert.equal(formatDate(""), "");
  assert.equal(formatDate("not-a-date"), "");
  assert.match(formatDate("2027-01-01T12:00:00+09:00"), /^2027\/01\/01$/);
});

test("formatMeasureLabel: 0回目・未設定を出さない", () => {
  assert.equal(formatMeasureLabel(0), "初回測定");
  assert.equal(formatMeasureLabel(null), "初回測定");
  assert.equal(formatMeasureLabel(undefined), "初回測定");
  assert.equal(formatMeasureLabel(NaN), "初回測定");
  assert.equal(formatMeasureLabel(1), "1回目");
  assert.equal(formatMeasureLabel(3), "3回目");
});

test("結果画面の見出し・印刷が履歴の空配列に依存していない", () => {
  assert.ok(!src.includes("{patientHistory.length}回目 / {formatDate(patientHistory[0]?.date)}"));
  assert.ok(!src.includes("measureNo: patientHistory.length"));
  assert.ok(src.includes("クイック解析\" : formatMeasureLabel(headingMeasureNo)"));
});
