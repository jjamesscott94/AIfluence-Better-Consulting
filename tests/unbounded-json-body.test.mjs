import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { test } from "node:test";

// Spec for the image-generation body limit and every other route that parses
// a JSON body with the same missing cap. These assertions fail while the
// handlers buffer the whole request.
const MAX_BYTES = 100_000;
const CHUNK_BYTES = 8 * 1024;
// A correct reader may consume the chunk that crosses the cap, then stop.
const MAX_PULL = MAX_BYTES + CHUNK_BYTES;
const TRANSCRIBE_FILE = "tmp/input.wav";

process.env.REPLICATE_API_TOKEN = "placeholder-not-a-real-token";
process.env.OPENAI_API_KEY = "placeholder-not-a-real-token";
process.env.ANTHROPIC_API_KEY = "placeholder-not-a-real-token";
// The OpenAI SDK uses node-fetch, not global fetch. Point it at a closed
// local port so a handler that parses before refusing cannot leave the machine.
process.env.OPENAI_BASE_URL = "http://127.0.0.1:9";

const fetchCalls = [];
globalThis.fetch = async (url, init) => {
  fetchCalls.push({
    url: String(url),
    bodyBytes: typeof init?.body === "string" ? Buffer.byteLength(init.body) : 0,
  });
  return new Response(
    JSON.stringify({
      id: "pred-test",
      status: "succeeded",
      output: ["https://example.test/image.png"],
    }),
    { status: 201, headers: { "content-type": "application/json" } }
  );
};

const imageRoute = await import("../src/app/api/replicate/generate-image/route.ts");
const openaiChatRoute = await import("../src/app/api/openai/chat/route.ts");
const anthropicChatRoute = await import("../src/app/api/anthropic/chat/route.ts");
const transcribeRoute = await import("../src/app/api/openai/transcribe/route.ts");

function jsonDocument(field, valueBytes) {
  const prefix = Buffer.from(`{"${field}":"`);
  const suffix = Buffer.from('"}');
  return {
    prefix,
    suffix,
    valueBytes,
    total: prefix.length + valueBytes + suffix.length,
  };
}

function countingJson(field, valueBytes) {
  const doc = jsonDocument(field, valueBytes);
  let pulled = 0;
  let phase = 0;
  let sentValue = 0;
  const filler = Buffer.alloc(CHUNK_BYTES, 0x61);
  const stream = new ReadableStream({
    pull(controller) {
      if (phase === 0) {
        controller.enqueue(doc.prefix);
        pulled += doc.prefix.length;
        phase = 1;
        return;
      }
      if (sentValue < doc.valueBytes) {
        const n = Math.min(CHUNK_BYTES, doc.valueBytes - sentValue);
        controller.enqueue(n === CHUNK_BYTES ? filler : filler.subarray(0, n));
        sentValue += n;
        pulled += n;
        return;
      }
      if (phase === 1) {
        controller.enqueue(doc.suffix);
        pulled += doc.suffix.length;
        phase = 2;
        controller.close();
      }
    },
  });
  return {
    stream,
    total: doc.total,
    get pulled() {
      return pulled;
    },
  };
}

function requestFor(pathname, field, valueBytes, headers = {}) {
  const body = countingJson(field, valueBytes);
  const request = new Request(`http://127.0.0.1${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body.stream,
    duplex: "half",
  });
  return { request, body };
}

async function invoke(handler, pathname, field, valueBytes, headers) {
  const callsBefore = fetchCalls.length;
  const { request, body } = requestFor(pathname, field, valueBytes, headers);
  let response = null;
  let thrown = null;
  try {
    response = await handler(request);
  } catch (error) {
    thrown = error;
  }
  return {
    response,
    thrown,
    pulled: body.pulled,
    total: body.total,
    fetchDelta: fetchCalls.length - callsBefore,
  };
}

function assertRejectedBeforeBuffering(result, label) {
  assert.equal(
    result.thrown,
    null,
    `${label} threw while reading the body (${result.thrown?.name ?? ""}). ` +
      `Pulled ${result.pulled} bytes; a capped handler returns 413 instead.`
  );
  assert.ok(result.response, `${label} did not return a response`);
  assert.equal(result.response.status, 413, `${label} status`);
  assert.ok(
    result.pulled <= MAX_PULL,
    `${label} pulled ${result.pulled} bytes; cap is ${MAX_BYTES}`
  );
  assert.equal(
    result.fetchDelta,
    0,
    `${label} called fetch before refusing the body`
  );
}

test("image generation rejects a chunked JSON body over 100000 bytes before buffering it", async () => {
  const result = await invoke(
    imageRoute.POST,
    "/api/replicate/generate-image",
    "prompt",
    180_000
  );
  assert.ok(result.total > MAX_BYTES);
  assertRejectedBeforeBuffering(result, "generate-image chunked");
});

test("image generation rejects a body whose Content-Length is over the cap", async () => {
  const planned = jsonDocument("prompt", 180_000);
  const result = await invoke(
    imageRoute.POST,
    "/api/replicate/generate-image",
    "prompt",
    180_000,
    { "content-length": String(planned.total) }
  );
  assertRejectedBeforeBuffering(result, "generate-image content-length");
});

test("image generation rejects a chunked body when Content-Length is under the cap", async () => {
  // Chunked requests can omit or understate Content-Length. Checking that
  // header and then parsing the stream still buffers the rest.
  const result = await invoke(
    imageRoute.POST,
    "/api/replicate/generate-image",
    "prompt",
    180_000,
    { "content-length": "32" }
  );
  assertRejectedBeforeBuffering(result, "generate-image understated length");
});

test("image generation still accepts a JSON body of exactly 100000 bytes", async () => {
  const overhead = jsonDocument("prompt", 0).total;
  const result = await invoke(
    imageRoute.POST,
    "/api/replicate/generate-image",
    "prompt",
    MAX_BYTES - overhead
  );
  assert.equal(result.total, MAX_BYTES);
  assert.equal(result.thrown, null);
  assert.equal(result.response.status, 200);
  const payload = await result.response.json();
  assert.deepEqual(payload.output, ["https://example.test/image.png"]);
  assert.equal(result.fetchDelta, 1);
});

test("openai chat rejects an oversized JSON body before buffering it", async () => {
  const result = await invoke(openaiChatRoute.POST, "/api/openai/chat", "messages", 180_000);
  assertRejectedBeforeBuffering(result, "openai chat");
});

test("anthropic chat rejects an oversized JSON body before buffering it", async () => {
  const result = await invoke(
    anthropicChatRoute.POST,
    "/api/anthropic/chat",
    "messages",
    180_000
  );
  assertRejectedBeforeBuffering(result, "anthropic chat");
});

test("audio transcription rejects an oversized JSON body before writing a file", async () => {
  mkdirSync("tmp", { recursive: true });
  rmSync(TRANSCRIBE_FILE, { force: true });
  try {
    const result = await invoke(
      transcribeRoute.POST,
      "/api/openai/transcribe",
      "audio",
      180_000
    );
    assert.equal(
      existsSync(TRANSCRIBE_FILE),
      false,
      "transcription wrote tmp/input.wav before refusing the body"
    );
    assertRejectedBeforeBuffering(result, "transcribe");
  } finally {
    rmSync(TRANSCRIBE_FILE, { force: true });
  }
});

test("chat and transcription still accept a JSON body within 100000 bytes", async () => {
  for (const [label, handler, pathname] of [
    ["openai chat", openaiChatRoute.POST, "/api/openai/chat"],
    ["anthropic chat", anthropicChatRoute.POST, "/api/anthropic/chat"],
  ]) {
    const result = await invoke(handler, pathname, "messages", 64);
    const status = result.response?.status;
    assert.notEqual(status, 413, `${label} rejected a small body`);
    assert.equal(result.pulled, result.total, `${label} did not accept the small body`);
  }

  rmSync(TRANSCRIBE_FILE, { force: true });
  const transcribed = await invoke(
    transcribeRoute.POST,
    "/api/openai/transcribe",
    "audio",
    8
  );
  assert.notEqual(transcribed.response?.status, 413);
  rmSync(TRANSCRIBE_FILE, { force: true });
});

test("image generation does not abort the process on an 80MB chunked body", async () => {
  const child = spawn(
    process.execPath,
    [
      "--max-old-space-size=48",
      "--experimental-strip-types",
      "--import",
      "./tests/register-resolve-hook.mjs",
      "tests/generate-image-heap-child.mjs",
    ],
    {
      env: {
        ...process.env,
        REPLICATE_API_TOKEN: "placeholder-not-a-real-token",
        BODY_BYTES: "80000000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    if (stderr.length < 4000) stderr += chunk;
  });

  const { code, signal } = await new Promise((resolve) => {
    child.on("close", (exitCode, exitSignal) => {
      resolve({ code: exitCode, signal: exitSignal });
    });
  });

  assert.equal(
    code,
    0,
    `child exited ${code} signal=${signal}. stdout=${stdout.trim()} stderr=${stderr.slice(0, 500)}`
  );
  assert.match(stdout, /STATUS 413/);
  assert.match(stdout, /FETCH_CALLS 0/);
});
