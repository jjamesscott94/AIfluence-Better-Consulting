export const MAX_JSON_BODY_BYTES = 1_000_000;

/**
 * Reads and parses a JSON request body, refusing to buffer more than
 * `maxBytes`. Oversized bodies are rejected with 413 from the declared
 * Content-Length when present, and otherwise as soon as the streamed byte
 * count passes the cap, so chunked uploads are never fully buffered.
 *
 * @param {Request} req
 * @param {number} [maxBytes]
 * @returns {Promise<{ ok: true, data: any } | { ok: false, response: Response }>}
 */
export async function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= maxBytes)) {
    req.body?.cancel().catch(() => {});
    return { ok: false, response: payloadTooLarge() };
  }

  if (!req.body) {
    return { ok: false, response: invalidJson() };
  }

  const reader = req.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => {});
      return { ok: false, response: payloadTooLarge() };
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, data: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, response: invalidJson() };
  }
}

function payloadTooLarge() {
  return new Response("Payload too large", { status: 413 });
}

function invalidJson() {
  return new Response("Invalid JSON body", { status: 400 });
}
