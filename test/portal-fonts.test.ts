import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/http/app.js";
import { portalPage } from "../src/portal/page.js";
import { createPortalRuntime } from "../src/portal/routes.js";
import { harness, listen, quietLog, testEnv } from "./helpers.js";

const HOST = "calls.example.com";

/** Sends the path exactly as written, so `..` segments reach the server. */
function get(base: string, path: string, host = HOST): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const target = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: target.hostname, port: target.port, path, headers: { host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function serve() {
  const env = testEnv({
    LIVE_PORTAL_ENABLED: "true",
    PORTAL_SESSION_SECRET: "portal-session-secret-value-32chars",
    PORTAL_ORIGIN: "https://calls.example.com",
  });
  const box = harness({ env });
  const runtime = createPortalRuntime({ env, store: box.store, log: quietLog() });
  const server = await listen(createApp({ env, store: box.store, calls: box.calls, portal: runtime }));
  return {
    base: server.base,
    close: async () => {
      await server.close();
      box.store.close();
    },
  };
}

test("the portal serves its two fonts without a session and caches them for a year", async () => {
  const live = await serve();
  try {
    for (const name of ["oswald.woff2", "source-sans-3.woff2"]) {
      const font = await get(live.base, `/portal/fonts/${name}`);
      assert.equal(font.status, 200, name);
      assert.equal(font.headers["content-type"], "font/woff2");
      assert.equal(font.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.equal(font.headers["x-content-type-options"], "nosniff");
      assert.equal(font.body.subarray(0, 4).toString("latin1"), "wOF2");
      assert.ok(font.body.equals(readFileSync(`public/portal/fonts/${name}`)), `${name} bytes`);
    }
  } finally {
    await live.close();
  }
});

test("every font the portal page asks for is served", async () => {
  const paths = new Set(portalPage().match(/\/portal\/fonts\/[^"')\s]+/g) ?? []);
  assert.ok(paths.size > 0);
  const live = await serve();
  try {
    for (const path of paths) {
      const font = await get(live.base, path);
      assert.equal(font.status, 200, path);
      assert.equal(font.headers["content-type"], "font/woff2", path);
    }
  } finally {
    await live.close();
  }
});

test("any other font path is not found, including files beside the fonts and traversal", async () => {
  const live = await serve();
  try {
    for (const path of [
      "/portal/fonts/oswald-OFL.txt",
      "/portal/fonts/unknown.woff2",
      "/portal/fonts/..%2F..%2F..%2Fpackage.json",
      "/portal/fonts/../../package.json",
      "/portal/fonts/constructor",
      "/portal/fonts/__proto__",
      "/portal/fonts/",
    ]) {
      const response = await get(live.base, path);
      assert.equal(response.status, 404, path);
      assert.notEqual(response.headers["content-type"], "font/woff2", path);
      assert.equal(response.body.includes("Morgan-agency-caller"), false, path);
      assert.equal(response.body.includes("SIL OPEN FONT LICENSE"), false, path);
    }
    const wrongHost = await get(live.base, "/portal/fonts/oswald.woff2", "evil.example");
    assert.equal(wrongHost.status, 404);
  } finally {
    await live.close();
  }
});
