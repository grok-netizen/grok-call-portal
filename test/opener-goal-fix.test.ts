import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { harness, testEnv } from "./helpers.js";
import { openStream } from "./stream-capture.js";

// OPENER_GOAL_FIX_ENABLED (calls 04fbfc3e and fd9c057a, 2026-11-01). xAI's per-response instructions on a
// response.create replace the session prompt for that one reply. Bob's server-asked first turns (casualFirstTurn,
// casualContinueTurn, goalFirstTurn) say "the reason, taken from the goal" but did not carry the goal, so the model had
// no goal on its first line and made one up: "I'm calling about Alex's appointment", "available for a short
// appointment this week". With the switch on, those first turns carry the session prompt, goal included.

const PROD = { NO_SELF_INTRO_ENABLED: "true", OWN_VOICE_NO_INTRO_ENABLED: "true", PERSONAL_CASUAL_ENABLED: "true", VOICE_REASONING_ROLEPLAY: "high", PERSONAL_SCOPE_FIX_ENABLED: "true", VOICE_KEYTERMS_ENABLED: "true", PERSONAL_OPT_OUT_REVIEW_ENABLED: "true" };

function firstTurns(sent: Record<string, unknown>[]): string[] {
  return sent
    .filter((event) => event.type === "response.create")
    .map((event) => (event.response as { instructions?: unknown } | undefined)?.instructions)
    .filter((text): text is string => typeof text === "string");
}

async function firstTurn(env: NodeJS.ProcessEnv, call: { goal: string; recipient: string; call_mode?: "phone_tree" }): Promise<string> {
  const box = harness({ env: testEnv(env) });
  try {
    const placed = await box.calls.placePersonal({ to: "+17135558801", on_behalf_of: "Sam", ...call });
    assert.equal(placed.httpStatus, 201, JSON.stringify(placed.body));
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const stream = openStream(box, placed.body.id as string);
    try {
      if (call.call_mode === "phone_tree") {
        // A person picks up on the business line (fd9c057a): the model says so, and Bob's no-intro goal turn is owed.
        stream.xai({ type: "response.function_call_arguments.done", name: "person_reached", call_id: "p1", arguments: "{}" });
        stream.xai({ type: "session.updated" });
      }
      mock.timers.tick(10_000);
      const turns = firstTurns(stream.sent);
      assert.ok(turns.length >= 1, `no first turn: ${JSON.stringify(stream.sent.map((e) => e.type))}`);
      return turns[0];
    } finally {
      stream.close();
      mock.timers.reset();
    }
  } finally {
    box.store.close();
  }
}

const RESTAURANT = { recipient: "the restaurant", goal: "Ask how late they're open tonight.", call_mode: "phone_tree" as const };
const ERRAND = { recipient: "the front desk", goal: "Ask what hours they're open on Sunday." };

for (const [label, call] of [["restaurant phone tree", RESTAURANT], ["personal errand", ERRAND]] as const) {
  for (const fixes of [undefined, "true"]) {
    test(`OPENER_GOAL_FIX_ENABLED: ${label}, own-voice no-intro, BOB_CALL_FIXES ${fixes ?? "off"}: the first turn has the goal only with the switch on`, async () => {
      const base = { ...PROD, ...(fixes ? { BOB_CALL_FIXES_ENABLED: fixes } : {}) };
      const off = await firstTurn(base, call);
      // The bug as traced: the turn asks for "the goal" but does not have it.
      assert.ok(!off.includes(call.goal), off);
      const on = await firstTurn({ ...base, OPENER_GOAL_FIX_ENABLED: "true" }, call);
      assert.ok(on.includes(call.goal), on);
      assert.doesNotMatch(on, /appointment/i);
      // The turn's own instructions follow the session prompt, word for word.
      assert.ok(on.endsWith(`# This turn\n${off}`), on);
    });
  }
}
