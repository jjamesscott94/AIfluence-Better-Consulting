export const MAX_JSON_BODY_BYTES = 1_000_000;

export class BodyTooLargeError extends Error {
  constructor() {
    super("Payload too large");
    this.name = "BodyTooLargeError";
  }
}

export function payloadTooLargeResponse() {
  return new Response("Payload too large", {
    status: 413,
    headers: { Connection: "close" },
  });
}

/**
 * Reads and parses a JSON request body, refusing to buffer more than
 * `maxBytes`. Never call `req.json()`/`req.text()` on untrusted requests:
 * they read the whole body into memory with no limit.
 */
export async function readJsonBody<T = unknown>(
  req: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES
): Promise<T> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length < 0 || length > maxBytes) {
      throw new BodyTooLargeError();
    }
  }

  if (!req.body) {
    throw new SyntaxError("Request body is empty");
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      reader.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}
