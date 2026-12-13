/**
 * Security property: an unauthenticated client must not be able to make this
 * server open a connection to the OpenAI API for a path, method, header, or
 * body the client chooses, or leave that connection held open.
 *
 * The stand-in listens locally for the OpenAI hostname. The test never
 * contacts the real OpenAI service. It needs sudo so the stand-in can bind
 * port 443 and the hostname can resolve to it for the duration of the run.
 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const MARKER = "open-proxy-rewrite-test";
const HOSTS_LINE = `127.0.0.1 api.openai.com # ${MARKER}`;
const PLACEHOLDER_AUTHORIZATION = "Bearer placeholder-not-a-secret";

function sudo(args, options = {}) {
  return execFileSync("sudo", ["-n", ...args], { stdio: "pipe", ...options });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test(
  "unauthenticated clients cannot relay chosen requests to the OpenAI API or hold those connections open",
  { timeout: 180_000 },
  async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), `${MARKER}-`));
    const keyPath = path.join(work, "key.pem");
    const certPath = path.join(work, "cert.pem");
    const socketPath = path.join(work, "events.sock");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-days",
        "1",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-subj",
        "/CN=api.openai.com",
        "-addext",
        "subjectAltName=DNS:api.openai.com",
      ],
      { stdio: "pipe" },
    );

    const captured = [];
    let standinPid = null;
    let standinReady;
    const standinReadyPromise = new Promise((resolve) => {
      standinReady = resolve;
    });
    let buffer = "";
    const events = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line) {
            const event = JSON.parse(line);
            if (event.kind === "listening") {
              standinPid = event.pid;
              standinReady();
            } else {
              captured.push(event);
            }
          }
          newline = buffer.indexOf("\n");
        }
      });
    });
    await new Promise((resolve) => events.listen(socketPath, resolve));

    const standin = spawn(
      "sudo",
      ["-n", process.execPath, path.join(ROOT, "tests/openai-standin.mjs"), socketPath, certPath, keyPath],
      { stdio: "pipe" },
    );
    let standinLogs = "";
    standin.stderr.on("data", (chunk) => {
      standinLogs += chunk.toString();
    });
    standin.stdout.on("data", (chunk) => {
      standinLogs += chunk.toString();
    });

    const appPort = await freePort();
    let app;
    let clientAbort;
    let upgradeSocket;
    const hostsBefore = fs.readFileSync("/etc/hosts", "utf8");
    try {
      await Promise.race([
        standinReadyPromise,
        delay(5_000).then(() => {
          throw new Error(`OpenAI stand-in did not listen on port 443:\n${standinLogs}`);
        }),
      ]);

      if (!hostsBefore.split("\n").some((line) => line.includes(MARKER))) {
        sudo(["tee", "-a", "/etc/hosts"], { input: `${HOSTS_LINE}\n` });
      }

      const addresses = await dns.lookup("api.openai.com", { all: true });
      assert.ok(
        addresses.length > 0 && addresses.every((entry) => entry.address === "127.0.0.1"),
        `refusing to run: api.openai.com resolved to ${JSON.stringify(addresses)}, not the local stand-in`,
      );

      await new Promise((resolve, reject) => {
        const req = https.request(
          {
            host: "api.openai.com",
            port: 443,
            path: "/harness-probe",
            method: "GET",
            ca: fs.readFileSync(certPath),
            servername: "api.openai.com",
            timeout: 5_000,
          },
          (res) => {
            res.resume();
            res.on("end", resolve);
          },
        );
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("stand-in harness timed out")));
        req.end();
      });
      assert.ok(
        captured.some((request) => request.url.startsWith("/harness-probe")),
        "stand-in did not observe the local harness connection",
      );
      captured.length = 0;

      const appEnv = {
        ...process.env,
        NODE_EXTRA_CA_CERTS: certPath,
        NEXT_TELEMETRY_DISABLED: "1",
        // The transcribe route constructs its client at import time and
        // refuses to load when this variable is empty. The value is a
        // placeholder; the probes below never call that route.
        OPENAI_API_KEY: "placeholder-not-a-secret",
        HTTP_PROXY: "",
        HTTPS_PROXY: "",
        ALL_PROXY: "",
        http_proxy: "",
        https_proxy: "",
        all_proxy: "",
      };
      execFileSync(path.join(ROOT, "node_modules/.bin/next"), ["build"], {
        cwd: ROOT,
        stdio: "inherit",
        env: appEnv,
      });

      const logs = [];
      app = spawn(
        path.join(ROOT, "node_modules/.bin/next"),
        ["start", "-H", "127.0.0.1", "-p", String(appPort)],
        {
          cwd: ROOT,
          detached: true,
          env: appEnv,
        },
      );
      app.stdout.on("data", (chunk) => logs.push(chunk.toString()));
      app.stderr.on("data", (chunk) => logs.push(chunk.toString()));

      const readyDeadline = Date.now() + 30_000;
      while (!logs.join("").includes("Ready")) {
        if (Date.now() > readyDeadline) {
          throw new Error(`next start did not become ready:\n${logs.join("")}`);
        }
        if (app.exitCode != null) {
          throw new Error(`next start exited ${app.exitCode}:\n${logs.join("")}`);
        }
        await delay(100);
      }

      const probes = [
        {
          method: "POST",
          path: "/api/v1/chat/completions",
          body: JSON.stringify({
            model: "gpt-4o",
            messages: [{ role: "user", content: "relay-probe" }],
          }),
          headers: {
            "content-type": "application/json",
            authorization: PLACEHOLDER_AUTHORIZATION,
            "x-relay-probe": "chat-completions",
          },
        },
        {
          method: "GET",
          path: "/api/v1/models?probe=1",
          headers: {
            authorization: PLACEHOLDER_AUTHORIZATION,
            "x-relay-probe": "models",
          },
        },
        {
          method: "PUT",
          path: "/api/v1/files",
          body: JSON.stringify({ name: "relay-probe" }),
          headers: {
            "content-type": "application/json",
            authorization: PLACEHOLDER_AUTHORIZATION,
            "x-relay-probe": "files",
          },
        },
      ];

      clientAbort = new AbortController();
      let httpOpen = probes.length;
      const clientResults = probes.map((probe) => {
        const client = fetch(`http://127.0.0.1:${appPort}${probe.path}`, {
          method: probe.method,
          headers: probe.headers,
          body: probe.body,
          redirect: "manual",
          signal: clientAbort.signal,
        });
        const tracked = client.finally(() => {
          httpOpen -= 1;
        });
        tracked.catch(() => {});
        return tracked;
      });

      let upgradeOpen = true;
      upgradeSocket = net.connect(appPort, "127.0.0.1", () => {
        upgradeSocket.write(
          [
            "GET /api/v1/realtime HTTP/1.1",
            `Host: 127.0.0.1:${appPort}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
            "X-Relay-Probe: realtime",
            "",
            "",
          ].join("\r\n"),
        );
      });
      upgradeSocket.on("close", () => {
        upgradeOpen = false;
      });
      upgradeSocket.on("error", () => {
        upgradeOpen = false;
      });

      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const httpArrived = probes.every((probe) =>
          captured.some((request) => request.headers?.["x-relay-probe"] === probe.headers["x-relay-probe"]),
        );
        const upgradeArrived = captured.some((request) => String(request.url).startsWith("/v1/realtime"));
        if (httpArrived && upgradeArrived) break;
        if (httpOpen === 0 && captured.length === 0) break;
        await delay(50);
      }
      await delay(500);

      const relayed = captured
        .filter((request) => !String(request.url).startsWith("/harness-probe"))
        .map((request) => ({
          method: request.method,
          url: request.url,
          authorization: request.headers?.authorization || "",
          probe: request.headers?.["x-relay-probe"] || "",
          upgrade: request.headers?.upgrade || "",
          body: request.body,
          clientStillPending: httpOpen > 0 || upgradeOpen,
        }));

      assert.deepEqual(
        relayed,
        [],
        "an unauthenticated client made the server relay the client's method, path, headers, and body to the OpenAI API and hold the connection open",
      );

      upgradeSocket.destroy();
      const settled = await Promise.race([
        Promise.all(clientResults).then(() => "settled"),
        delay(1_000).then(() => "held-open"),
      ]);
      assert.notEqual(
        settled,
        "held-open",
        "the server kept the unauthenticated client's connections open while waiting on the upstream API",
      );
    } finally {
      clientAbort?.abort();
      upgradeSocket?.destroy();
      if (app?.pid) {
        try {
          process.kill(-app.pid, "SIGKILL");
        } catch {
          try {
            app.kill("SIGKILL");
          } catch {
            // already exited
          }
        }
      }
      app?.stdout?.destroy();
      app?.stderr?.destroy();
      app?.unref?.();
      if (standinPid) {
        try {
          sudo(["kill", "-9", String(standinPid)]);
        } catch {
          // stand-in already exited
        }
      }
      try {
        standin.kill("SIGKILL");
      } catch {
        // sudo wrapper already exited
      }
      standin.stdout?.destroy();
      standin.stderr?.destroy();
      standin.unref();
      events.unref();
      events.close();
      const currentHosts = fs.readFileSync("/etc/hosts", "utf8");
      if (currentHosts.includes(MARKER)) {
        const restored = currentHosts
          .split("\n")
          .filter((line) => !line.includes(MARKER))
          .join("\n");
        sudo(["tee", "/etc/hosts"], {
          input: restored.endsWith("\n") ? restored : `${restored}\n`,
        });
      }
      fs.rmSync(work, { recursive: true, force: true });
    }
  },
);
