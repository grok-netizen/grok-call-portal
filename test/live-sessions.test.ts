import assert from "node:assert/strict";
import test from "node:test";
import { endLiveSession, registerLiveSession, unregisterLiveSession } from "../src/voice/live-sessions.js";

test("a hang-up ends the call's session once, and a stream that closes late leaves the next stream's session alone", () => {
  const ended: string[] = [];
  const first = (reason: string) => ended.push(`first ${reason}`);
  const second = (reason: string) => ended.push(`second ${reason}`);
  registerLiveSession("call-1", first);
  registerLiveSession("call-1", second);
  unregisterLiveSession("call-1", first);
  endLiveSession("call-1", "portal_hangup");
  endLiveSession("call-1", "portal_hangup");
  endLiveSession("call-2", "hangup_requested");
  assert.deepEqual(ended, ["second portal_hangup"]);
});
