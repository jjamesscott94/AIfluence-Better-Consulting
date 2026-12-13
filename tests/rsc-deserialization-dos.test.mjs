/**
 * Security property: an unauthenticated HTTP client must not be able to stop
 * this app's single Node server from answering later requests.
 *
 * Next.js 14.2.7 deserializes a multipart Server Action body on App Router
 * routes before it checks that the action id exists. A cycle of `$@` chunk
 * references makes that deserialization spin and the process stops serving
 * every route until it is restarted. These tests fail while that is true and
 * pass once a crafted request no longer takes the process down.
 *
 * Run from the repository root:
 *   node --test tests/rsc-deserialization-dos.test.mjs
 *
 * The child build/start process is given an obvious placeholder for
 * OPENAI_API_KEY so an unrelated route module can load. It is not a credential.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const placeholderKeyName = "OPENAI_API_KEY";
const respondWithinMs = 3000;

function multipartBody(fields) {
  const boundary = "----rsctestboundary";
  let body = "";
  for (const [name, value] of fields) {
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  }
  body += `--${boundary}--\r\n`;
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function cycleFields(length) {
  const fields = [];
  for (let i = 0; i < length; i++) {
    const next = (i + 1) % length;
    fields.push([String(i), `"$@${next.toString(16)}"`]);
  }
  return fields;
}

async function run(command, args, env) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk;
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  const [code] = await once(child, "exit");
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited ${code}\n${logs.slice(-2000)}`);
  }
}

async function buildApp() {
  await run("npx", ["next", "build"], {
    [placeholderKeyName]: "placeholder",
  });
}

function startServer(port) {
  const child = spawn("npx", ["next", "start", "-p", String(port)], {
    cwd: root,
    env: {
      ...process.env,
      [placeholderKeyName]: "placeholder",
      NODE_ENV: "production",
    },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => {
    logs += chunk;
  });
  child.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  return {
    logs: () => logs,
    async stop() {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
        }
      }
      await Promise.race([
        once(child, "exit"),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
    },
  };
}

async function exchange(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(respondWithinMs),
  });
  await response.arrayBuffer();
  return response.status;
}

async function waitUntilServing(origin, server) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < 20000) {
    try {
      const status = await exchange(`${origin}/`);
      if (status === 200) return;
      lastError = new Error(`status ${status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(
    `server did not start: ${lastError}\n${server.logs().slice(-1500)}`,
  );
}

async function serverKeepsAnswering(origin) {
  const home = await exchange(`${origin}/`);
  const otherRoute = await exchange(`${origin}/api/deepgram`);
  assert.equal(typeof home, "number");
  assert.equal(typeof otherRoute, "number");
}

const cases = [
  {
    name: "two-chunk cycle posted to the home page without an Origin header",
    path: "/",
    fields: cycleFields(2),
    origin: null,
  },
  {
    name: "three-chunk cycle posted to the home page with Origin matching Host",
    path: "/",
    fields: cycleFields(3),
    origin: "match-host",
  },
  {
    name: "two-chunk cycle posted to an unknown app path without an Origin header",
    path: "/no-such-page",
    fields: cycleFields(2),
    origin: null,
  },
];

test("crafted server-component requests do not take the node server offline", { timeout: 180000 }, async () => {
  await buildApp();
  const failures = [];

  for (const [index, entry] of cases.entries()) {
    const port = 3900 + index;
    const origin = `http://127.0.0.1:${port}`;
    const server = startServer(port);
    try {
      await waitUntilServing(origin, server);
      const payload = multipartBody(entry.fields);
      const headers = {
        "content-type": payload.contentType,
        "next-action": "not-a-real-action",
      };
      if (entry.origin === "match-host") {
        headers.origin = origin;
      }
      try {
        await exchange(`${origin}${entry.path}`, {
          method: "POST",
          headers,
          body: payload.body,
        });
      } catch {
        // The attack request itself may stay open. The property under test is
        // that other requests are still answered afterward.
      }
      await serverKeepsAnswering(origin);
    } catch (error) {
      failures.push(`${entry.name}: ${error.name === "TimeoutError" ? "the server stopped answering a later request" : error.message}`);
    } finally {
      await server.stop();
    }
  }

  assert.deepEqual(failures, []);
});
