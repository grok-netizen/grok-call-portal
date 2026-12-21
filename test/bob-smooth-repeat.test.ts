import assert from "node:assert/strict";
import test from "node:test";
import { sessionBox } from "./session-box.js";

// BOB_SMOOTH_ENABLED and the repeat guard (a review of this branch): with BOB_ATTITUDE_ENABLED, a reply that starts word
// for word as one of Bob's last ten lines is stopped as it streams, and he is asked for new words. A goodbye said again
// ("Alright, take care, bye!" after the same line, or after "Alright, I'll let Alex know. Take care, bye!") is such a
// reply, so Bob's bye was cut mid-word and he was told not to repeat himself. On, a line that says bye, or one that
// starts like an earlier line that said bye, is never stopped for repeating: a goodbye may be said again.

const OPENER = "Hey Alex, quick one about Saturday.";

/** Bob's lines so far, then a reply that streams `words` so far. The repeat_cut events, and what was sent to xAI. */
function streaming(smooth: boolean | undefined, said: string[], words: string) {
  const box = sessionBox("smooth-repeat", { attitude: true, ...(smooth === undefined ? {} : { smooth }) });
  try {
    box.start();
    box.bobSays(OPENER);
    for (const line of said) box.bobSays(line);
    box.xai({ type: "response.created", response: { id: "r-next" } });
    box.xai({ type: "response.output_audio_transcript.delta", response_id: "r-next", item_id: "a-next", delta: words });
    return {
      cuts: box.events.filter((event) => event.type === "repeat_cut").map((event) => event.detail),
      cancelled: box.sent().some((event) => event.type === "response.cancel"),
    };
  } finally {
    box.stop();
  }
}

test("switch off: a goodbye that starts like Bob's earlier goodbye is cut as a repeat, as today", () => {
  const result = streaming(undefined, ["Alright, take care, bye!"], "Alright, take care, bye");
  assert.equal(result.cuts.length, 1, JSON.stringify(result.cuts));
  assert.match(result.cuts[0], /policy=attitude/);
  assert.equal(result.cancelled, true);
});

test("switch on: a goodbye may be said again, and a line that starts like an earlier goodbye is not stopped", () => {
  for (const [said, words] of [
    [["Alright, take care, bye!"], "Alright, take care, bye"],
    [["Alright, I'll let Alex know. Take care, bye!"], "Alright, I'll let Alex know"],
    [["Okay, talk soon!"], "Okay, talk soon, bye"],
  ] as const) {
    const result = streaming(true, [...said], words);
    assert.deepEqual(result.cuts, [], `${said[0]} -> ${words}`);
    assert.equal(result.cancelled, false, `${said[0]} -> ${words}`);
  }
});

test("switch on: a line that is not a goodbye is still stopped when it repeats one, as today", () => {
  const result = streaming(true, ["So Alex wanted to know about Saturday at seven."], "So Alex wanted to know about Saturday");
  assert.equal(result.cuts.length, 1, JSON.stringify(result.cuts));
  assert.equal(result.cancelled, true);
});
