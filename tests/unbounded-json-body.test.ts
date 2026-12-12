/**
 * Spec for the unbounded JSON body limit on AI routes.
 *
 * These tests fail while a route reads an entire request body with no cap.
 * They pass once every covered route rejects bodies over MAX_BYTES with
 * HTTP 413 and stops reading once that cap is reached.
 *
 * Run from the repository root:
 *   node --experimental-strip-types --import ./tests/register-next-server-hook.mjs --test tests/unbounded-json-body.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { POST as anthropicPost } from "../src/app/api/anthropic/chat/route.ts";
import { POST as openaiPost } from "../src/app/api/openai/chat/route.ts";

const MAX_BYTES = 1_000_000;
const READ_SLACK = 64 * 1024;
const OVERSIZE_BYTES = MAX_BYTES + READ_SLACK + 256 * 1024;
const TRANSCRIBE_FILE = "tmp/input.wav";

process.env.OPENAI_API_KEY = "placeholder";
process.env.REPLICATE_API_TOKEN = "placeholder";

const { POST: transcribePost } = await import(
  "../src/app/api/openai/transcribe/route.ts"
);
const { POST: replicatePost } = await import(
  "../src/app/api/replicate/generate-image/route.ts"
);

type PostHandler = (req: Request) => Promise<Response>;

function countingBody(totalBytes: number): {
  stream: ReadableStream<Uint8Array>;
  bytesPulled: () => number;
} {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(64 * 1024, totalBytes - pulled);
      pulled += size;
      controller.enqueue(Buffer.alloc(size, 0x61));
    },
  });
  return { stream, bytesPulled: () => pulled };
}

async function expectRejected(
  handler: PostHandler,
  headers: Record<string, string>
): Promise<void> {
  const body = countingBody(OVERSIZE_BYTES);
  const request = new Request("http://localhost/api/test", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: body.stream,
    duplex: "half",
  });

  let response: Response;
  try {
    response = await handler(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert.fail(
      `expected HTTP 413 before the body was parsed; handler threw after reading ${body.bytesPulled()} bytes: ${message}`
    );
  }

  assert.equal(response.status, 413);
  const pulled = body.bytesPulled();
  assert.ok(
    pulled <= MAX_BYTES + READ_SLACK,
    `handler kept reading past the cap: read ${pulled} bytes, limit is ${MAX_BYTES}`
  );
}

const routes: Array<{ name: string; handler: PostHandler }> = [
  { name: "openai chat", handler: openaiPost },
  { name: "anthropic chat", handler: anthropicPost },
  { name: "replicate generate-image", handler: replicatePost },
  { name: "openai transcribe", handler: transcribePost },
];

for (const route of routes) {
  test(`${route.name} rejects a chunked body over ${MAX_BYTES} bytes`, async () => {
    await expectRejected(route.handler, {});
  });

  test(`${route.name} rejects a declared content-length over ${MAX_BYTES} bytes`, async () => {
    await expectRejected(route.handler, {
      "content-length": String(OVERSIZE_BYTES),
    });
  });
}

test("openai transcribe does not write the upload before rejecting it", async () => {
  fs.rmSync(TRANSCRIBE_FILE, { force: true });
  try {
    await expectRejected(transcribePost, {});
    assert.equal(fs.existsSync(TRANSCRIBE_FILE), false);
  } finally {
    fs.rmSync(TRANSCRIBE_FILE, { force: true });
  }
});
