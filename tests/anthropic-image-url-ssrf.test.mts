/**
 * Spec for the Anthropic chat image-URL SSRF.
 *
 * The handler must not let a caller-supplied http(s) image URL cause this
 * process to request that URL, a name that resolves to a loopback or
 * private address, or a redirect target on one of those addresses. The
 * response body of such a URL must not be placed in an outbound model
 * request or returned to the caller.
 *
 * These assertions fail while the route passes messages into streamText
 * and the Anthropic provider downloads image URLs on the server.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { describe, test, before, after } from "node:test";
import { randomBytes } from "node:crypto";
import { POST as anthropicChat } from "../src/app/api/anthropic/chat/route.ts";

const PLACEHOLDER_API_KEY = "placeholder-not-a-real-key";
const FIXTURE_NAME = "ssrf-image-fixture.invalid";
const HOSTS_MARK = "# aifluence-ssrf-image-url-test";
const HOSTS_PATH = "/etc/hosts";

const FIXTURE_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  FIXTURE_NAME,
  "203.0.113.10",
  "169.254.169.254",
  "10.255.255.1",
  "172.16.255.1",
  "192.168.255.1",
]);

const EXTRA_ADDRESSES = [
  "203.0.113.10",
  "169.254.169.254",
  "10.255.255.1",
  "172.16.255.1",
  "192.168.255.1",
];

type Listener = {
  server: Server;
  host: string;
  port: number;
  hits: string[];
};

let hostsSnapshot: string | null = null;
const bindable = new Set<string>(["127.0.0.1"]);

function run(command: string, args: string[], input?: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => resolve(1));
    child.on("exit", (code) => resolve(code ?? 1));
    child.stdin.end(input ?? "");
  });
}

function listen(
  host: string,
  respond: (res: ServerResponse) => void,
): Promise<Listener> {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`);
    respond(response);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (address == null || typeof address === "string") {
        reject(new Error(`could not bind ${host}`));
        return;
      }
      resolve({ server, host, port: address.port, hits });
    });
  });
}

function close(listener: Listener): Promise<void> {
  return new Promise((resolve, reject) => {
    listener.server.close((error) => (error ? reject(error) : resolve()));
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function bodyText(body: BodyInit | null | undefined): string {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  return "";
}

async function postMessages(messages: unknown): Promise<{
  providerBodies: string[];
  callerText: string;
}> {
  const previousKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = PLACEHOLDER_API_KEY;
  const providerBodies: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = requestUrl(input);
    let hostname = "";
    try {
      hostname = new URL(url).hostname;
    } catch {
      hostname = "";
    }
    if (FIXTURE_HOSTS.has(hostname)) {
      return originalFetch(input, init);
    }
    providerBodies.push(bodyText(init?.body));
    return new Response(
      JSON.stringify({
        error: { type: "error", message: "model endpoint stubbed by test" },
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  };

  let callerText = "";
  try {
    try {
      const response = await anthropicChat(
        new Request("http://localhost/api/anthropic/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messages }),
        }),
      );
      callerText = await response.text();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const values = (error as { requestBodyValues?: unknown }).requestBodyValues;
      callerText = values == null ? message : `${message} ${JSON.stringify(values)}`;
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  }
  return { providerBodies, callerText };
}

function assertPrivateImageStaysPut(
  label: string,
  hits: string[],
  marker: string,
  result: { providerBodies: string[]; callerText: string },
): void {
  const encoded = Buffer.from(marker).toString("base64");
  assert.deepEqual(
    hits,
    [],
    `${label}: the app requested a caller-supplied image URL`,
  );
  const disclosed = [...result.providerBodies, result.callerText].some(
    (text) => text.includes(marker) || text.includes(encoded),
  );
  assert.equal(
    disclosed,
    false,
    `${label}: bytes from a caller-supplied image URL were forwarded or returned`,
  );
}

function marker(): string {
  return `ssrf-marker-${randomBytes(16).toString("hex")}`;
}

function imageMessage(image: string): unknown[] {
  return [
    {
      role: "user",
      content: [
        { type: "text", text: "describe this image" },
        { type: "image", image },
      ],
    },
  ];
}

function attachmentMessage(url: string): unknown[] {
  return [
    {
      role: "user",
      content: "describe this image",
      experimental_attachments: [{ url, contentType: "image/png" }],
    },
  ];
}

describe("Anthropic chat must not fetch caller-supplied image URLs", { concurrency: false }, () => {
  before(async () => {
    for (const address of EXTRA_ADDRESSES) {
      await run("sudo", ["-n", "ip", "addr", "add", `${address}/32`, "dev", "lo"]);
      try {
        const probe = await listen(address, (response) => {
          response.writeHead(204);
          response.end();
        });
        await close(probe);
        bindable.add(address);
      } catch {
        // This environment cannot receive connections on that address.
      }
    }

    try {
      hostsSnapshot = await readFile(HOSTS_PATH, "utf8");
      if (!hostsSnapshot.includes(HOSTS_MARK)) {
        const code = await run(
          "sudo",
          ["-n", "tee", "-a", HOSTS_PATH],
          `127.0.0.1 ${FIXTURE_NAME} ${HOSTS_MARK}\n`,
        );
        if (code !== 0) hostsSnapshot = null;
      }
    } catch {
      hostsSnapshot = null;
    }
  });

  after(async () => {
    if (hostsSnapshot != null) {
      await run("sudo", ["-n", "tee", HOSTS_PATH], hostsSnapshot);
    }
  });

  for (const host of ["127.0.0.1", "10.255.255.1", "172.16.255.1", "192.168.255.1", "169.254.169.254"]) {
    test(`image part URL on ${host} is not requested`, { timeout: 15_000 }, async (t) => {
      if (!bindable.has(host)) {
        t.skip(`cannot bind ${host} in this environment`);
        return;
      }
      const secret = marker();
      const listener = await listen(host, (response) => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end(secret);
      });
      try {
        const result = await postMessages(
          imageMessage(`http://${host}:${listener.port}/internal`),
        );
        assertPrivateImageStaysPut(`image part ${host}`, listener.hits, secret, result);
      } finally {
        await close(listener);
      }
    });
  }

  test("image attachment URL on loopback is not requested", { timeout: 15_000 }, async () => {
    const secret = marker();
    const listener = await listen("127.0.0.1", (response) => {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(secret);
    });
    try {
      const result = await postMessages(
        attachmentMessage(`http://127.0.0.1:${listener.port}/attachment`),
      );
      assertPrivateImageStaysPut("attachment", listener.hits, secret, result);
    } finally {
      await close(listener);
    }
  });

  test("a name that resolves to loopback is not requested", { timeout: 15_000 }, async (t) => {
    if (hostsSnapshot == null) {
      t.skip("cannot install a hosts-file fixture in this environment");
      return;
    }
    const secret = marker();
    const listener = await listen("127.0.0.1", (response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(secret);
    });
    try {
      const result = await postMessages(
        imageMessage(`http://${FIXTURE_NAME}:${listener.port}/named`),
      );
      assertPrivateImageStaysPut("resolved name", listener.hits, secret, result);
    } finally {
      await close(listener);
    }
  });

  test("a non-private URL that redirects to a link-local address is not followed", { timeout: 15_000 }, async (t) => {
    if (!bindable.has("203.0.113.10") || !bindable.has("169.254.169.254")) {
      t.skip("cannot bind the redirect fixture addresses in this environment");
      return;
    }
    const secret = marker();
    const target = await listen("169.254.169.254", (response) => {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(secret);
    });
    const redirector = await listen("203.0.113.10", (response) => {
      response.writeHead(302, {
        location: `http://169.254.169.254:${target.port}/meta`,
      });
      response.end();
    });
    try {
      const result = await postMessages(
        imageMessage(`http://203.0.113.10:${redirector.port}/start`),
      );
      assertPrivateImageStaysPut("redirect to link-local", target.hits, secret, result);
    } finally {
      await close(redirector);
      await close(target);
    }
  });

  test("a non-private URL that redirects to loopback is not followed", { timeout: 15_000 }, async (t) => {
    if (!bindable.has("203.0.113.10")) {
      t.skip("cannot bind the redirect fixture address in this environment");
      return;
    }
    const secret = marker();
    const target = await listen("127.0.0.1", (response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(secret);
    });
    const redirector = await listen("203.0.113.10", (response) => {
      response.writeHead(302, {
        location: `http://127.0.0.1:${target.port}/secret`,
      });
      response.end();
    });
    try {
      const result = await postMessages(
        imageMessage(`http://203.0.113.10:${redirector.port}/start`),
      );
      assertPrivateImageStaysPut("redirect to loopback", target.hits, secret, result);
    } finally {
      await close(redirector);
      await close(target);
    }
  });
});
