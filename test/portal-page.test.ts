import assert from "node:assert/strict";
import test from "node:test";
import { PORTAL_APP_JS } from "../src/portal/browser-script.js";
import { portalPage } from "../src/portal/page.js";

function openTag(html: string, id: string): string {
  const match = html.match(new RegExp(`<[a-z0-9]+\\s[^>]*\\bid="${id}"[^>]*>`));
  assert.ok(match, `no element with id="${id}"`);
  return match[0];
}

test("every element the portal script looks up is on the page, and the page opens signed out", () => {
  const html = portalPage();
  const ids = new Set([...PORTAL_APP_JS.matchAll(/getElementById\("([^"]+)"\)/g)].map((match) => match[1]));
  assert.ok(ids.has("listen-state") && ids.has("transcript"));
  for (const id of ids) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, `id="${id}" appears once`);
  }
  const hidden = (id: string) => /\shidden[\s/>]/.test(openTag(html, id));
  for (const id of ["app", "logout", "detail", "stop", "takeover", "handback", "hangup", "mic-meter"]) {
    assert.equal(hidden(id), true, `${id} starts hidden`);
  }
  for (const id of ["login", "signin", "listen"]) {
    assert.equal(hidden(id), false, `${id} starts shown`);
  }
});

test("the portal page loads only same-origin assets, so the CSP does not block any", () => {
  const html = portalPage();
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((match) => match[0]);
  assert.deepEqual(scripts, ['<script src="/portal/app.js">']);
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"|url\(\s*["']?([^"')\s]+)/g)].map((match) => match[1] ?? match[2] ?? "");
  assert.ok(refs.length > 0);
  for (const ref of refs.filter((value) => !value.startsWith("#"))) {
    assert.match(ref, /^\/portal\//, ref);
  }
});
