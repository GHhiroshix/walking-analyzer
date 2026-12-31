import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// App.jsx 内の normalizeEmail / isValidEmailFormat / passwordResetErrorMessage を取り出して検証する
const src = readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
function extract(name) {
  const m = src.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  assert.ok(m, `${name} が見つかりません`);
  return new Function(`${m[0]}; return ${name};`)();
}
const normalizeEmail = extract("normalizeEmail");
const isValidEmailFormat = extract("isValidEmailFormat");
const passwordResetErrorMessage = extract("passwordResetErrorMessage");

test("normalizeEmail: アドレス内の半角スペースを取り除く", () => {
  assert.equal(normalizeEmail("s_hiroshix@yahoo.co. jp"), "s_hiroshix@yahoo.co.jp");
  assert.equal(normalizeEmail("  s_hiroshix@yahoo.co.jp  "), "s_hiroshix@yahoo.co.jp");
});

test("normalizeEmail: 全角英数字・全角記号・全角スペースを半角化する", () => {
  assert.equal(normalizeEmail("ｓ＿ｈｉｒｏｓｈｉｘ＠ｙａｈｏｏ．ｃｏ．ｊｐ"), "s_hiroshix@yahoo.co.jp");
  assert.equal(normalizeEmail("s_hiroshix@yahoo.co.　jp"), "s_hiroshix@yahoo.co.jp");
  assert.equal(normalizeEmail(null), "");
});

test("isValidEmailFormat", () => {
  assert.ok(isValidEmailFormat("s_hiroshix@yahoo.co.jp"));
  assert.ok(!isValidEmailFormat("s_hiroshix@yahoo.co. jp"));
  assert.ok(!isValidEmailFormat("not-an-email"));
});

test("passwordResetErrorMessage: 原因別に出し分ける", () => {
  assert.match(passwordResetErrorMessage({ code: "validation_failed" }), /形式/);
  assert.match(passwordResetErrorMessage({ status: 429 }), /待って/);
  assert.match(passwordResetErrorMessage({ message: "redirect_to not allowed" }), /運営者/);
  assert.match(passwordResetErrorMessage({ message: "boom" }), /送信できませんでした/);
});
