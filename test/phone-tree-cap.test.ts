import assert from "node:assert/strict";
import test from "node:test";
import type { PlaceCallResult } from "../src/calls/service.js";
import { harness, testEnv } from "./helpers.js";

const phoneTree = {
  recipient: "GEICO claims",
  goal: "Ask GEICO claims for the status of the owner's claim and give them the claim number 123456.",
  call_mode: "phone_tree",
};

// Every call is placed at the harness's fixed time, so all of them fall in one rolling 24 hours.
// Each dialed call is marked completed, so the concurrency limit never decides a result.
async function placePhoneTreeCalls(box: ReturnType<typeof harness>, count: number): Promise<PlaceCallResult[]> {
  const results: PlaceCallResult[] = [];
  for (let i = 0; i < count; i += 1) {
    const result = await box.calls.placePersonal({ ...phoneTree, to: `+1800555030${i}` });
    if (result.httpStatus === 201) box.store.updateCall(result.body.id, { status: "completed" });
    results.push(result);
  }
  return results;
}

test("with PHONE_TREE_CAP_ENFORCED unset, the 6th, 7th, and 8th phone-tree calls in 24 hours are dialed", async () => {
  const box = harness();
  try {
    const results = await placePhoneTreeCalls(box, 8);
    assert.deepEqual(results.map((result) => result.httpStatus), [201, 201, 201, 201, 201, 201, 201, 201]);
    assert.ok(results.every((result) => result.body.callMode === "phone_tree"));
    assert.equal(box.telephony.requests.length, 8);
  } finally {
    box.store.close();
  }
});

test("with PHONE_TREE_CAP_ENFORCED=true, the 6th phone-tree call in 24 hours is refused as before", async () => {
  const box = harness({ env: testEnv({ PHONE_TREE_CAP_ENFORCED: "true" }) });
  try {
    const results = await placePhoneTreeCalls(box, 7);
    assert.deepEqual(results.map((result) => result.httpStatus), [201, 201, 201, 201, 201, 422, 422]);
    const sixth = results[5].body;
    assert.equal(sixth.code, "PHONE_TREE_CAP");
    assert.equal(sixth.status, "refused");
    assert.equal(sixth.error, "The daily phone-tree cap of 5 is reached. Wait and try again.");
    assert.equal(box.telephony.requests.length, 5);

    const person = await box.calls.placePersonal({ ...phoneTree, to: "+18005550399", call_mode: "person" });
    assert.equal(person.httpStatus, 201);
    assert.equal(box.telephony.requests.length, 6);
  } finally {
    box.store.close();
  }
});

test("only the exact string true turns PHONE_TREE_CAP_ENFORCED on", async () => {
  assert.equal(testEnv().PHONE_TREE_CAP_ENFORCED, false);
  assert.equal(testEnv({ PHONE_TREE_CAP_ENFORCED: "true" }).PHONE_TREE_CAP_ENFORCED, true);
  for (const value of ["TRUE", "True", "1", "yes", "on", " true", "false", ""]) {
    const env = testEnv({ PHONE_TREE_CAP_ENFORCED: value });
    assert.equal(env.PHONE_TREE_CAP_ENFORCED, false, value);
    const box = harness({ env });
    try {
      const results = await placePhoneTreeCalls(box, 6);
      assert.deepEqual(results.map((result) => result.httpStatus), [201, 201, 201, 201, 201, 201], value);
    } finally {
      box.store.close();
    }
  }
});

test("with CALL_LENGTH_CAPS_ENFORCED=true, a phone-tree call past the old daily limit is still capped at 3600 seconds", async () => {
  const box = harness({ env: testEnv({ CALL_LENGTH_CAPS_ENFORCED: "true" }) });
  try {
    await placePhoneTreeCalls(box, 5);
    const tooLong = await box.calls.placePersonal({ ...phoneTree, to: "+18005550311", max_duration_seconds: 3601 });
    assert.equal(tooLong.httpStatus, 400);
    assert.equal(tooLong.body.code, "BAD_REQUEST");
    assert.equal(tooLong.body.error, "max_duration_seconds must be an integer from 30 to 3600.");
    assert.equal(box.telephony.requests.length, 5);

    const longest = await box.calls.placePersonal({ ...phoneTree, to: "+18005550312", max_duration_seconds: 3600 });
    assert.equal(longest.httpStatus, 201);
    assert.equal(box.store.getCall(longest.body.id)?.maxDurationSeconds, 3600);
    assert.equal(box.telephony.requests.at(-1)?.timeLimit, 3660);
  } finally {
    box.store.close();
  }
});
