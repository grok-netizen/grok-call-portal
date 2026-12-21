import assert from "node:assert/strict";
import test from "node:test";
import { languageHint } from "../src/calls/personal.js";
import { exactMenuChoice, settledMenuChoice } from "../src/voice/phone-tree.js";
import { harness, testEnv } from "./helpers.js";
import { openStream } from "./stream-capture.js";

// Not behind any switch: xAI ignores a bare "es" or "pt", so Spanish and Portuguese send a regional variant.
test("Spanish and Portuguese send a regional hint; other hints are unchanged", () => {
  const hints: [string | null, string][] = [
    ["spanish", "es-MX"],
    ["Spanish", "es-MX"],
    ["es", "es-MX"],
    ["es-US", "es-MX"],
    ["es-us", "es-MX"],
    ["es-MX", "es-MX"],
    ["es-ES", "es-ES"],
    ["es-ar", "es-MX"],
    ["portuguese", "pt-BR"],
    ["pt", "pt-BR"],
    ["pt-BR", "pt-BR"],
    ["pt-PT", "pt-PT"],
    ["vietnamese", "vi"],
    ["vi-VN", "vi"],
    ["english", "en"],
    ["en", "en"],
    ["fr", "fr"],
    ["korean", "ko"],
    [null, "en"],
    ["klingon", "en"],
  ];
  for (const [language, hint] of hints) assert.equal(languageHint(language), hint, String(language));
});

test("a Spanish personal call sends es-MX to xAI", async () => {
  const box = harness({ env: testEnv() });
  try {
    const placed = await box.calls.placePersonal({
      to: "+17135557661",
      recipient: "the front desk",
      goal: "Move Friday's appointment to Saturday morning.",
      language: "Spanish",
    });
    assert.equal(placed.httpStatus, 201);
    const stream = openStream(box, placed.body.id);
    const update = stream.sent.find((event) => event.type === "session.update") as {
      session: { audio: { input: { transcription: { language_hint: string } } } };
    };
    stream.close();
    assert.equal(update.session.audio.input.transcription.language_hint, "es-MX");
  } finally {
    box.store.close();
  }
});

test("a phone-tree language menu still finds Spanish for an es-MX call", () => {
  const menu = "For English, press 1. For Spanish, press 2.";
  const context = { goal: "Ask about my claim.", language: "es-MX" };
  assert.equal(exactMenuChoice(menu, context)?.key, "2");
  assert.equal(settledMenuChoice(menu.split(/(?<=\.)\s+/), context)?.key, "2");
  assert.equal(exactMenuChoice(menu, { ...context, language: "en" })?.key, "1");
});
