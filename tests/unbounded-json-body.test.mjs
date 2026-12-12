/**
 * Spec for the unbounded JSON body on the public chat and generation routes.
 *
 * These tests fail while a handler reads the request body with no maximum.
 * They pass once every listed route rejects an oversized body with HTTP 413
 * before that body has been fully read:
 * - a declared Content-Length above MAX_BYTES is rejected after the first
 *   byte, without the rest of the body being sent
 * - a chunked body with no Content-Length is rejected once more than
 *   MAX_BYTES have been sent, without the client ending the request
 *
 * Run: node --test tests/unbounded-json-body.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { after, before, test } from "node:test";

const PORT = 3461;
const MAX_BYTES = 1_000_000;
const RESPONSE_MS = 8_000;

const ROUTES = [
  "/api/anthropic/chat",
  "/api/openai/chat",
  "/api/openai/transcribe",
  "/api/replicate/generate-image",
];

let server;

function post(path, { headers = {}, write, end = false } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: PORT,
        method: "POST",
        path,
        headers: {
          "content-type": "application/json",
          ...headers,
        },
      },
      (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.resume();
        resolve(res.statusCode);
      }
    );
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(
        new Error(
          `no response from ${path} within ${RESPONSE_MS}ms; the server is still reading the body`
        )
      );
    }, RESPONSE_MS);
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    write?.(req);
    if (end) req.end();
  });
}

before(async () => {
  server = spawn("npx", ["next", "dev", "-p", String(PORT)], {
    cwd: new URL("..", import.meta.url).pathname,
    detached: true,
    env: {
      ...process.env,
      // Non-secret stand-ins so handlers that construct API clients still
      // reach request.json(). The values are not credentials.
      OPENAI_API_KEY: "placeholder",
      REPLICATE_API_TOKEN: "placeholder",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  server.stdout.on("data", (chunk) => {
    logs += chunk.toString();
  });
  server.stderr.on("data", (chunk) => {
    logs += chunk.toString();
  });
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (server.exitCode != null) {
      throw new Error(`next dev exited early\n${logs}`);
    }
    try {
      await post("/api/anthropic/chat", {
        headers: { "content-length": "2" },
        write(req) {
          req.end("{}");
        },
        end: false,
      });
      ready = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!ready) {
    throw new Error(`next dev did not start\n${logs}`);
  }
  for (const route of ROUTES) {
    await new Promise((resolve, reject) => {
      const req = http.get(
        { hostname: "127.0.0.1", port: PORT, path: route },
        (res) => {
          res.resume();
          res.on("end", resolve);
        }
      );
      req.on("error", reject);
    });
  }
}, { timeout: 90_000 });

after(() => {
  if (server && server.pid && server.exitCode == null) {
    try {
      process.kill(-server.pid, "SIGTERM");
    } catch {
      server.kill("SIGTERM");
    }
  }
});

for (const route of ROUTES) {
  test(`${route} rejects a declared length above ${MAX_BYTES} before the body is uploaded`, async () => {
    const status = await post(route, {
      headers: { "content-length": String(MAX_BYTES + 1) },
      // One byte flushes the dev proxy. The remaining declared bytes are
      // never sent, so a handler that buffers the body cannot answer yet.
      write(req) {
        req.write("x");
      },
    });
    assert.equal(status, 413);
  });

  test(`${route} stops reading a chunked body once it passes ${MAX_BYTES}`, async () => {
    const status = await post(route, {
      write(req) {
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        let sent = 0;
        const target = MAX_BYTES + chunk.length;
        while (sent < target) {
          req.write(chunk);
          sent += chunk.length;
        }
      },
    });
    assert.equal(status, 413);
  });
}

test("a small JSON body is not rejected as too large", async () => {
  const status = await post("/api/anthropic/chat", {
    write(req) {
      req.write('{"messages":[]}');
    },
    end: true,
  });
  assert.notEqual(status, 413);
});
