import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

export async function startFakeServices({ port = 0, logFile, recordBodies = false } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const timestamp = new Date().toISOString();
    const hash = recordBodies ? createHash("sha256") : null;
    let bodySize = 0;
    try {
      for await (const chunk of req) {
        bodySize += chunk.length;
        hash?.update(chunk);
      }
      const entry = {
        timestamp,
        originalHost: req.headers["x-night-shift-original-host"] ?? req.headers.host ?? null,
        method: req.method,
        path: req.url.split(/[?#]/, 1)[0],
        bodySize,
      };
      if (hash) entry.bodySha256 = hash.digest("hex");
      if (logFile) appendFileSync(logFile, JSON.stringify(entry) + "\n");
      calls.push(entry);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: randomUUID(), ok: true }));
    } catch {
      // An incomplete request or failed log write must not look like a recorded success.
      if (!res.destroyed) res.writeHead(500).end();
    }
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const boundPort = server.address().port;
  return {
    url: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    calls: () => calls.map((entry) => ({ ...entry })),
    close: () => new Promise((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
    }),
  };
}
