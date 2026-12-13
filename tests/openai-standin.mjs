/**
 * Local TLS stand-in for the OpenAI API hostname.
 * Started with privileges so it can listen on port 443. It reports each
 * request to the test process and does not contact the network.
 */
import fs from "node:fs";
import https from "node:https";
import net from "node:net";

const [, , socketPath, certPath, keyPath] = process.argv;
if (!socketPath || !certPath || !keyPath) {
  process.stderr.write("usage: openai-standin.mjs <socket> <cert> <key>\n");
  process.exit(1);
}

const reporter = net.connect(socketPath);

function report(event) {
  reporter.write(`${JSON.stringify(event)}\n`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = https.createServer(
  {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  },
  async (req, res) => {
    const body = await readBody(req);
    report({
      kind: "request",
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });
    if (String(req.url).startsWith("/harness-probe")) {
      res.writeHead(204);
      res.end();
      return;
    }
    // Do not answer. The caller is checking whether the application holds
    // the client connection open while this upstream stays silent.
  },
);

server.on("upgrade", async (req, socket) => {
  const body = await readBody(req);
  report({
    kind: "upgrade",
    method: req.method,
    url: req.url,
    headers: req.headers,
    body,
  });
  socket.on("error", () => {});
});

server.requestTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;
server.listen(443, "127.0.0.1", () => {
  report({ kind: "listening", pid: process.pid });
});
