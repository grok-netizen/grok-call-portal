import { ATTITUDE_BLOCK } from "../src/voice/attitude.js";

// Call 71f526b0 added three lines to BOB_ATTITUDE_ENABLED's attitude block: a missed joke said another way (7a), who
// made whom (7b), and a role-play role kept (7c). Stream records made on older mains with the switch on had the block
// without them, so they compare what a call does now with those lines taken back out. Each is removed as it is written
// in a prompt, and as it is written inside the JSON of a message to xAI (none has a quote or a backslash in it). Nothing
// else is touched, so a record still matches only when those lines are the whole difference.

/** The lines call 71f526b0 added, as they are in the block. */
export const ATTITUDE_71F526B0_LINES = ATTITUDE_BLOCK.split("\n").filter((line) =>
  /^- (?:Know who made whom|If a joke misses|Role-play: )/.test(line),
);

/** `value` with the lines call 71f526b0 added to the attitude block taken out of every string in it, at any depth. */
export function withoutAttitudeAdditions<T>(value: T): T {
  if (typeof value === "string") {
    let text: string = value;
    for (const line of ATTITUDE_71F526B0_LINES) text = text.split(`\n${line}`).join("").split(`\\n${line}`).join("");
    return text as T;
  }
  if (Array.isArray(value)) return value.map((item) => withoutAttitudeAdditions(item)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutAttitudeAdditions(item)])) as T;
  }
  return value;
}
