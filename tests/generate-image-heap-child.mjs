// Subprocess for the body-limit spec. Exits 0 only when the image route
// rejects an oversized chunked JSON body with HTTP 413. A process abort
// while parsing that body is a failure of this spec.
process.env.REPLICATE_API_TOKEN = "placeholder-not-a-real-token";

let fetchCalls = 0;
globalThis.fetch = async () => {
  fetchCalls += 1;
  return new Response(
    JSON.stringify({
      id: "pred-test",
      status: "succeeded",
      output: ["https://example.test/image.png"],
    }),
    { status: 201, headers: { "content-type": "application/json" } }
  );
};

const { POST } = await import("../src/app/api/replicate/generate-image/route.ts");

const total = Number(process.env.BODY_BYTES || 80_000_000);
const chunkSize = 64 * 1024;
const filler = Buffer.alloc(chunkSize, 0x61);
const prefix = Buffer.from('{"prompt":"');
const suffix = Buffer.from('"}');
let sent = 0;
let phase = 0;

const stream = new ReadableStream({
  pull(controller) {
    if (phase === 0) {
      controller.enqueue(prefix);
      phase = 1;
      return;
    }
    if (sent < total) {
      const n = Math.min(chunkSize, total - sent);
      controller.enqueue(n === chunkSize ? filler : filler.subarray(0, n));
      sent += n;
      return;
    }
    controller.enqueue(suffix);
    controller.close();
  },
});

const response = await POST(
  new Request("http://127.0.0.1/api/replicate/generate-image", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: stream,
    duplex: "half",
  })
);

console.log(`STATUS ${response.status}`);
console.log(`FETCH_CALLS ${fetchCalls}`);
process.exit(response.status === 413 && fetchCalls === 0 ? 0 : 2);
