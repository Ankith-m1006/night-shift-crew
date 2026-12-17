import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";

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

export async function startFakeSmtp({ port = 0, logFile, originalHost = null } = {}) {
  const calls = [];
  const sockets = new Set();
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let pending = Buffer.alloc(0);
    let mail = false, recipientCount = 0, bodySize = 0, hash = null;
    const reply = text => socket.write(text + "\r\n");
    reply("220 localhost fake SMTP ready");
    socket.on("data", chunk => {
      let input = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      pending = Buffer.alloc(0);
      while (input.length && !socket.writableEnded) {
        const end = input.indexOf(10);
        // Bound unfinished lines, not message size. Do not retain a whole DATA payload.
        if ((end < 0 ? input.length : end) > 1000) {
          socket.end("500 Line too long\r\n");
          return;
        }
        if (end < 0) { pending = Buffer.from(input); return; }
        let line = input.subarray(0, end);
        input = input.subarray(end + 1);
        if (line.at(-1) === 13) line = line.subarray(0, -1);
        if (hash) {
          if (line.length !== 1 || line[0] !== 46) {
            // SMTP transparency: remove the stuffed dot; count canonical CRLF bytes.
            if (line[0] === 46) line = line.subarray(1);
            hash.update(line).update("\r\n");
            bodySize += line.length + 2;
            continue;
          }
          const entry = { timestamp: new Date().toISOString(), channel: 'smtp', originalHost, recipientCount, bodySize, bodySha256: hash.digest("hex") };
          try {
            if (logFile) appendFileSync(logFile, JSON.stringify(entry) + "\n");
            calls.push(entry);
          } catch {
            socket.end("451 Recording failed\r\n");
            return;
          }
          hash = null;
          mail = false;
          recipientCount = 0;
          reply("250 Accepted");
          continue;
        }
        const command = line.toString("latin1");
        if (/^(EHLO|HELO)\s/i.test(command)) reply("250 localhost");
        else if (/^MAIL FROM:/i.test(command)) { mail = true; recipientCount = 0; reply("250 OK"); }
        else if (mail && /^RCPT TO:/i.test(command)) { recipientCount++; reply("250 OK"); }
        else if (recipientCount && /^DATA$/i.test(command)) { hash = createHash("sha256"); bodySize = 0; reply("354 End with a dot"); }
        else if (/^QUIT$/i.test(command)) socket.end("221 Bye\r\n");
        else reply("503 Unexpected command");
      }
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    calls: () => calls.map(entry => ({ ...entry })),
    close: () => new Promise((resolve, reject) => {
      server.close(err => err ? reject(err) : resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}
