import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { clampChatContentWidth, clampChatContentFontSize, terminalFontSize } = await jiti.import("../hooks/useChatAppearance.ts");

test("chat width validation preserves the default and supported range", () => {
  assert.equal(clampChatContentWidth(undefined), 768);
  assert.equal(clampChatContentWidth("invalid"), 768);
  assert.equal(clampChatContentWidth(500), 600);
  assert.equal(clampChatContentWidth(1104), 1104);
  assert.equal(clampChatContentWidth(2400), 2000);
});

test("chat font size preserves the default and bounds stored or supplied values", () => {
  for (const value of [undefined, null, "invalid", Infinity, NaN]) {
    assert.equal(clampChatContentFontSize(value), 15);
  }
  assert.equal(clampChatContentFontSize(8), 12);
  assert.equal(clampChatContentFontSize("18"), 18);
  assert.equal(clampChatContentFontSize(18.7), 19);
  assert.equal(clampChatContentFontSize(30), 24);
});

test("the terminal keeps 13px at the default chat size and moves with the slider", () => {
  for (const value of [undefined, null, "invalid", 15]) assert.equal(terminalFontSize(value), 13);
  assert.equal(terminalFontSize(12), 10);
  assert.equal(terminalFontSize(18), 16);
  assert.equal(terminalFontSize(24), 22);
  assert.equal(terminalFontSize(30), 22);
});
