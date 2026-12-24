import { expect, test } from "bun:test";
import { isChatPaneVisibleOnMobile } from "./chat-shell";

// Galaxy等のモバイル幅（md未満）では、更新ボタンを押しても
// チャットペインが hidden のままで更新画面が見えなかった退行の防止。
test("updater screen shows the chat pane on mobile widths", () => {
  expect(isChatPaneVisibleOnMobile("updater", null, false)).toBe(true);
});

test("chat list keeps the pane hidden on mobile widths when no chat is open", () => {
  expect(isChatPaneVisibleOnMobile("chat", null, false)).toBe(false);
  expect(isChatPaneVisibleOnMobile("chat", "chat-1", false)).toBe(true);
  expect(isChatPaneVisibleOnMobile("chat", null, true)).toBe(true);
});
