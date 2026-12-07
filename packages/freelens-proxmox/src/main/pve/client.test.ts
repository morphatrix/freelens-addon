import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { MAX_FRAME_BYTES } from "../../common/validate";
import { createHttpsTransport, failureKind, PveError } from "./client";
import { probeTls } from "./tls";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

let dir: string;
let cert: string;
let key: string;
let server: https.Server;
let port: number;
let calls = 0;
let handler: Handler;
let rawBody: Buffer = Buffer.alloc(0);

const json = (res: ServerResponse, status: number, obj: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pve-test-"));
  const k = path.join(dir, "k");
  const c = path.join(dir, "c");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
      "-days",
      "1",
      "-keyout",
      k,
      "-out",
      c,
    ],
    { stdio: "ignore" },
  );
  cert = fs.readFileSync(c, "utf8");
  key = fs.readFileSync(k, "utf8");
  server = https.createServer({ cert, key }, (req, res) => {
    calls++;
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      rawBody = Buffer.concat(chunks);
      handler(req, res, rawBody.toString());
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server?.closeAllConnections();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  fs.rmSync(dir, { recursive: true, force: true });
});

const base = () => ({ address: "localhost", port, tokenId: "a@pve!x", secret: "s3cret", ca: [cert] });
const fp = () => new X509Certificate(cert).fingerprint256;

describe("createHttpsTransport", () => {
  it("GET returns data", async () => {
    handler = (req, res) => {
      expect(req.url).toBe("/api2/json/version?a=1");
      json(res, 200, { data: { version: "8.2" } });
    };
    const t = createHttpsTransport(base());
    expect(await t.request("GET", "/version", { a: 1 })).toEqual({ version: "8.2" });
  });

  it("sends token header", async () => {
    let auth = "";
    handler = (req, res) => {
      auth = String(req.headers.authorization);
      json(res, 200, { data: 1 });
    };
    await createHttpsTransport(base()).request("GET", "/version");
    expect(auth).toBe("PVEAPIToken=a@pve!x=s3cret");
  });

  it("POST form encoding", async () => {
    let ct = "";
    let got = "";
    handler = (req, res, body) => {
      ct = String(req.headers["content-type"]);
      got = body;
      json(res, 200, { data: "UPID" });
    };
    await createHttpsTransport(base()).request("POST", "/x", { a: "b c", n: 2, f: true });
    expect(ct).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(got).get("a")).toBe("b c");
    expect(new URLSearchParams(got).get("n")).toBe("2");
    expect(new URLSearchParams(got).get("f")).toBe("true");
  });

  it("PVE error message surfaces", async () => {
    handler = (_req, res) => json(res, 500, { data: null, message: "VM 100 not running\n" });
    const err = await createHttpsTransport(base())
      .request("POST", "/x")
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: PveError) => e,
      );
    expect(err).toBeInstanceOf(PveError);
    expect(err.status).toBe(500);
    expect(err.message).toContain("VM 100 not running");
    expect(err.message).not.toContain("s3cret");
    expect(err.message).not.toContain("PVEAPIToken");
  });

  it("falls back to HTTP status", async () => {
    handler = (_req, res) => {
      res.writeHead(403, "");
      res.end("nope");
    };
    const err = await createHttpsTransport(base())
      .request("GET", "/x")
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: PveError) => e,
      );
    expect(err.message).toBe("HTTP 403");
  });

  it("falls back to the HTTP status message, never the header or secret", async () => {
    handler = (_req, res) => {
      res.writeHead(401, "authentication failure");
      res.end("nope");
    };
    const err = await createHttpsTransport(base())
      .request("GET", "/x")
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: PveError) => e,
      );
    expect(err.status).toBe(401);
    expect(err.message).toBe("authentication failure");
    expect(err.message).not.toContain("s3cret");
    expect(err.message).not.toContain("PVEAPIToken");
  });

  it("untrusted cert rejected", async () => {
    calls = 0;
    handler = (_req, res) => json(res, 200, { data: 1 });
    const { ca: _ca, ...o } = base();
    const err = await createHttpsTransport(o)
      .request("GET", "/version")
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: PveError) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toContain("s3cret");
    expect(calls).toBe(0);
  });

  it("pinned fingerprint accepted", async () => {
    handler = (_req, res) => json(res, 200, { data: "ok" });
    const { ca: _ca, ...o } = base();
    const t = createHttpsTransport({ ...o, tlsFingerprint: fp().toLowerCase().replaceAll(":", "") });
    expect(await t.request("GET", "/version")).toBe("ok");
  });

  it("pinned mismatch rejects before request", async () => {
    calls = 0;
    handler = (_req, res) => json(res, 200, { data: 1 });
    const { ca: _ca, ...o } = base();
    const bad = fp().replace(/^../, (h) => (h === "AA" ? "BB" : "AA"));
    const err = await createHttpsTransport({ ...o, tlsFingerprint: bad })
      .request("POST", "/x", { p: "v" })
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: PveError) => e,
      );
    expect(err).toBeInstanceOf(PveError);
    expect(err.message).toContain("certificat change");
    expect(err.message).toContain(fp());
    expect(err.message).not.toContain("s3cret");
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(0);
  });

  it("invalid pin rejects without CA fallback", async () => {
    calls = 0;
    handler = (_req, res) => json(res, 200, { data: 1 });
    const err = await createHttpsTransport({ ...base(), tlsFingerprint: "AB:CD" })
      .request("GET", "/version")
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: PveError) => e,
      );
    expect(err.message).toBe("empreinte invalide");
    expect(calls).toBe(0);
  });

  it("body cap", async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.end(`{"data":"${"x".repeat(5000)}"}`);
    };
    const err = await createHttpsTransport({ ...base(), maxBodyBytes: 1000 })
      .request("GET", "/x")
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: PveError) => e,
      );
    expect(err.message).toBe("reponse trop volumineuse");
  });

  it("IP address does not match DNS SAN", async () => {
    handler = (_req, res) => json(res, 200, { data: 1 });
    await expect(
      createHttpsTransport({ ...base(), address: "127.0.0.1" }).request("GET", "/version"),
    ).rejects.toBeInstanceOf(Error);
  });

  it("timeout", async () => {
    handler = () => {};
    const err = await createHttpsTransport({ ...base(), timeoutMs: 150 })
      .request("GET", "/version")
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: PveError) => e,
      );
    expect(err).toBeInstanceOf(PveError);
    expect(err.message).toMatch(/timeout/i);
  });
});

describe("probeTls", () => {
  it("untrusted then trusted with ca", async () => {
    const a = await probeTls("localhost", port);
    expect(a.trusted).toBe(false);
    expect(a.fingerprint).toBe(fp());
    expect(a.subject).toContain("localhost");
    const b = await probeTls("localhost", port, 5000, [cert]);
    expect(b.trusted).toBe(true);
    const c = await probeTls("127.0.0.1", port, 5000, [cert]);
    expect(c.trusted).toBe(false);
  });
});

describe("openWebSocket", () => {
  let wss: WebSocketServer;
  let upgrades: { url?: string; auth?: string }[] = [];
  let mode: "accept" | "deny" | "hang" = "accept";

  beforeAll(() => {
    wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      upgrades.push({ url: req.url, auth: req.headers.authorization });
      if (mode === "hang") return;
      if (mode === "deny") {
        socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => ws.send("hello"));
    });
  });

  afterAll(() => {
    for (const c of wss.clients) c.terminate();
    wss.close();
  });

  afterEach(() => {
    mode = "accept";
  });

  const wsPath = "/nodes/n1/vncwebsocket?port=5900&vncticket=x";

  it("sends token header", async () => {
    upgrades = [];
    const ws = await createHttpsTransport(base()).openWebSocket(wsPath);
    expect(upgrades).toEqual([
      { url: "/api2/json/nodes/n1/vncwebsocket?port=5900&vncticket=x", auth: "PVEAPIToken=a@pve!x=s3cret" },
    ]);
    ws.close();
  });

  it("closes the socket when a frame exceeds the frame limit", async () => {
    const ws = await createHttpsTransport(base()).openWebSocket(wsPath);
    const failed = new Promise<Error>((r) => ws.on("error", r));
    for (const c of wss.clients) if (c.readyState === 1) c.send(Buffer.alloc(MAX_FRAME_BYTES + 1));
    expect((await failed).message).toMatch(/max payload/i);
  });

  it("passes subprotocols", async () => {
    const ws = await createHttpsTransport(base()).openWebSocket(wsPath, ["binary"]);
    expect(ws.protocol).toBe("binary");
    ws.close();
  });

  it("pinned mismatch rejects without upgrade", async () => {
    upgrades = [];
    const { ca: _ca, ...o } = base();
    const bad = fp().replace(/^../, (h) => (h === "AA" ? "BB" : "AA"));
    const err = await createHttpsTransport({ ...o, tlsFingerprint: bad })
      .openWebSocket(wsPath)
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: Error) => e,
      );
    expect(err.message).toContain("certificat change");
    expect(err.message).not.toContain("s3cret");
    await new Promise((r) => setTimeout(r, 100));
    expect(upgrades).toHaveLength(0);
  });

  it("pinned match opens", async () => {
    const { ca: _ca, ...o } = base();
    const ws = await createHttpsTransport({ ...o, tlsFingerprint: fp() }).openWebSocket(wsPath);
    expect(ws.readyState).toBe(1);
    ws.close();
  });

  it("invalid pin rejects without connection", async () => {
    upgrades = [];
    const err = await createHttpsTransport({ ...base(), tlsFingerprint: "AB:CD" })
      .openWebSocket(wsPath)
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: Error) => e,
      );
    expect(err.message).toBe("empreinte invalide");
    expect(upgrades).toHaveLength(0);
  });

  it("untrusted certificate without pin rejects", async () => {
    const { ca: _ca, ...o } = base();
    await expect(createHttpsTransport({ ...o, ca: [] }).openWebSocket(wsPath)).rejects.toBeInstanceOf(Error);
  });

  it("rejects with HTTP status when the upgrade is refused", async () => {
    mode = "deny";
    const err = await createHttpsTransport(base())
      .openWebSocket(wsPath)
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: PveError) => e,
      );
    expect(err.message).toBe("HTTP 401");
    expect(err.status).toBe(401);
  });

  it("rejects when the upgrade is never answered", async () => {
    mode = "hang";
    const err = await createHttpsTransport({ ...base(), timeoutMs: 200 })
      .openWebSocket(wsPath)
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (e: Error) => e,
      );
    expect(err.message).not.toContain("s3cret");
  });
});

describe("requestRaw, gzip and upload", () => {
  it("requestRaw returns root keys next to data in extra", async () => {
    handler = (_req, res) => json(res, 200, { data: [1], changes: "diff" });
    const r = await createHttpsTransport(base()).requestRaw<number[]>("GET", "/nodes/n/network");
    expect(r.data).toEqual([1]);
    expect(r.extra).toEqual({ changes: "diff" });
  });

  it("request decodes a gzip body", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(gzipSync(JSON.stringify({ data: { ok: true } })));
    };
    expect(await createHttpsTransport(base()).request("GET", "/nodes/n/journal")).toEqual({ ok: true });
  });

  it("rejects a gzip body that decodes past the limit", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.end(gzipSync(JSON.stringify({ data: "x".repeat(5000) })));
    };
    await expect(createHttpsTransport({ ...base(), maxBodyBytes: 1000 }).request("GET", "/x")).rejects.toBeInstanceOf(
      PveError,
    );
  });

  const mkFile = (bytes: Buffer) => {
    const f = path.join(dir, `up-${Math.random().toString(36).slice(2)}.iso`);
    fs.writeFileSync(f, bytes);
    return f;
  };

  it("upload streams multipart with fields before the file", async () => {
    const bytes = Buffer.concat([Buffer.from([0, 255, 13, 10, 1, 2]), Buffer.alloc(200000, 7)]);
    const f = mkFile(bytes);
    let ct = "";
    let cl = "";
    let auth = "";
    handler = (req, res) => {
      ct = String(req.headers["content-type"]);
      cl = String(req.headers["content-length"]);
      auth = String(req.headers.authorization);
      json(res, 200, { data: "UPID:x" });
    };
    const sent: number[] = [];
    const r = await createHttpsTransport(base()).upload(
      "/nodes/n/storage/s/upload",
      { content: "iso" },
      { path: f, name: "x.iso", size: bytes.length },
      (n) => sent.push(n),
      new AbortController().signal,
    );
    expect(r).toBe("UPID:x");
    expect(auth).toBe("PVEAPIToken=a@pve!x=s3cret");
    const boundary = /boundary=(.+)$/.exec(ct)?.[1] ?? "";
    expect(boundary.length).toBeGreaterThan(10);
    expect(Number(cl)).toBe(rawBody.length);
    const text = rawBody.toString("latin1");
    expect(text.indexOf('name="content"')).toBeGreaterThan(-1);
    expect(text.indexOf('name="content"')).toBeLessThan(text.indexOf('name="filename"'));
    expect(text).toContain('name="filename"; filename="x.iso"');
    expect(text).toContain("iso");
    expect(rawBody.includes(bytes)).toBe(true);
    expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);
    expect(sent.at(-1)).toBe(bytes.length);
    expect(sent).toEqual([...sent].sort((a, b) => a - b));
  });

  it("upload escapes quotes and CRLF in the filename", async () => {
    const f = mkFile(Buffer.from("abc"));
    handler = (_req, res) => json(res, 200, { data: null });
    await createHttpsTransport(base()).upload(
      "/u",
      {},
      { path: f, name: 'a"b\r\nc.iso', size: 3 },
      () => {},
      new AbortController().signal,
    );
    const text = rawBody.toString("latin1");
    expect(text).toContain('filename="a%22b%0D%0Ac.iso"');
    expect(text.split("\r\n").some((l) => l.startsWith("c.iso"))).toBe(false);
  });

  it("upload rejects and stops when aborted", async () => {
    const f = mkFile(Buffer.alloc(8 * 1024 * 1024, 1));
    handler = (_req, res) => json(res, 200, { data: null });
    const ac = new AbortController();
    const p = createHttpsTransport({ ...base(), timeoutMs: 20000 }).upload(
      "/u",
      {},
      { path: f, name: "big.iso", size: 8 * 1024 * 1024 },
      (n) => {
        if (n > 0) ac.abort();
      },
      ac.signal,
    );
    p.catch(() => {});
    await expect(p).rejects.toBeInstanceOf(PveError);
  });

  it("upload rejects at once when already aborted", async () => {
    const f = mkFile(Buffer.from("abc"));
    const ac = new AbortController();
    ac.abort();
    const before = calls;
    await expect(
      createHttpsTransport(base()).upload("/u", {}, { path: f, name: "a", size: 3 }, () => {}, ac.signal),
    ).rejects.toBeInstanceOf(PveError);
    expect(calls).toBe(before);
  });

  it("upload surfaces an HTTP error message", async () => {
    const f = mkFile(Buffer.from("abc"));
    handler = (_req, res) => json(res, 400, { message: "bad iso" });
    await expect(
      createHttpsTransport(base()).upload(
        "/u",
        {},
        { path: f, name: "a", size: 3 },
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ message: "bad iso", status: 400 });
  });

  it("upload waits for a slow answer after the body is sent", async () => {
    const f = mkFile(Buffer.from("abc"));
    handler = (_req, res) => {
      setTimeout(() => json(res, 200, { data: "UPID:slow" }), 500);
    };
    const r = await createHttpsTransport({ ...base(), timeoutMs: 150, uploadResponseTimeoutMs: 5000 }).upload(
      "/u",
      {},
      { path: f, name: "a", size: 3 },
      () => {},
      new AbortController().signal,
    );
    expect(r).toBe("UPID:slow");
  });

  it("upload times out when the answer never comes", async () => {
    const f = mkFile(Buffer.from("abc"));
    handler = () => {};
    await expect(
      createHttpsTransport({ ...base(), timeoutMs: 150, uploadResponseTimeoutMs: 300 }).upload(
        "/u",
        {},
        { path: f, name: "a", size: 3 },
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toThrow(/timeout/);
  });
});

describe("failure kinds", () => {
  const closedPort = async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const p = (s.address() as AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    return p;
  };
  const transport = (extra: Record<string, unknown> = {}) => createHttpsTransport({ ...base(), ...extra });
  const hangSockets: Duplex[] = [];

  afterEach(() => {
    for (const s of hangSockets.splice(0)) s.destroy();
  });

  it("tags a refused connection as connect", async () => {
    const t = createHttpsTransport({ ...base(), address: "127.0.0.1", port: await closedPort() });
    const err = await t.request("GET", "/version").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PveError);
    expect(failureKind(err)).toBe("connect");
  });

  it("tags a connect timeout as connect", async () => {
    const raw = net.createServer((s) => hangSockets.push(s));
    await new Promise<void>((r) => raw.listen(0, "127.0.0.1", r));
    try {
      const t = createHttpsTransport({
        ...base(),
        address: "127.0.0.1",
        port: (raw.address() as AddressInfo).port,
        timeoutMs: 200,
      });
      await expect(t.request("POST", "/x")).rejects.toMatchObject({ kind: "connect" });
    } finally {
      for (const s of hangSockets.splice(0)) s.destroy();
      await new Promise<void>((r) => raw.close(() => r()));
    }
  });

  it("tags a response timeout as timeout", async () => {
    handler = () => {};
    await expect(transport({ timeoutMs: 200 }).request("GET", "/slow")).rejects.toMatchObject({ kind: "timeout" });
  });

  it("tags a reset after the handshake as reset", async () => {
    handler = (req) => req.socket.destroy();
    const err = await transport()
      .request("POST", "/reset")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PveError);
    expect(failureKind(err)).toBe("reset");
  });

  it("tags a pin mismatch as tls", async () => {
    handler = (_req, res) => json(res, 200, { data: 1 });
    const { ca: _ca, ...o } = base();
    const other = fp().replace(/^../, (h) => (h === "AA" ? "BB" : "AA"));
    await expect(
      createHttpsTransport({ ...o, tlsFingerprint: other }).request("GET", "/version"),
    ).rejects.toMatchObject({ kind: "tls" });
  });

  it("tags an untrusted certificate as tls", async () => {
    const err = await transport({ ca: [] })
      .request("GET", "/version")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PveError);
    expect(failureKind(err)).toBe("tls");
  });

  it("tags an HTTP error as http", async () => {
    handler = (_req, res) => json(res, 500, { data: null, message: "boom" });
    await expect(transport().request("GET", "/fail500")).rejects.toMatchObject({ kind: "http", status: 500 });
  });

  it("tags the body cap as http", async () => {
    handler = (_req, res) => json(res, 200, { data: "x".repeat(5000) });
    await expect(transport({ maxBodyBytes: 1000 }).request("GET", "/big")).rejects.toMatchObject({ kind: "http" });
  });

  it("tags a refused websocket as connect", async () => {
    const t = createHttpsTransport({ ...base(), address: "127.0.0.1", port: await closedPort() });
    const err = await t.openWebSocket("/ws").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PveError);
    expect(failureKind(err)).toBe("connect");
  });

  it("tags an untrusted certificate on a websocket as tls", async () => {
    await expect(transport({ ca: [] }).openWebSocket("/ws")).rejects.toMatchObject({ kind: "tls" });
  });

  it("tags a refused upload as connect", async () => {
    const f = path.join(dir, "kind-up.bin");
    fs.writeFileSync(f, "abc");
    const t = createHttpsTransport({ ...base(), address: "127.0.0.1", port: await closedPort() });
    await expect(
      t.upload("/u", {}, { path: f, name: "a", size: 3 }, () => {}, new AbortController().signal),
    ).rejects.toMatchObject({ kind: "connect" });
  });

  it("tags an upload reset after the handshake as reset", async () => {
    handler = (req) => req.socket.destroy();
    const f = path.join(dir, "kind-up2.bin");
    fs.writeFileSync(f, "abc");
    await expect(
      transport().upload("/u", {}, { path: f, name: "a", size: 3 }, () => {}, new AbortController().signal),
    ).rejects.toMatchObject({ kind: "reset" });
  });

  it("failureKind reads the kind of a PveError only", () => {
    expect(failureKind(new PveError("x", undefined, "reset"))).toBe("reset");
    expect(failureKind(new Error("x"))).toBeUndefined();
    expect(failureKind("x")).toBeUndefined();
  });
});

describe("IPv6 literal address", () => {
  let v6: https.Server;
  let v6port: number;
  const seen: { url?: string; host?: string }[] = [];
  let wss: WebSocketServer;

  beforeAll(async () => {
    v6 = https.createServer({ cert, key }, (req, res) => {
      seen.push({ url: req.url, host: req.headers.host });
      json(res, 200, { data: { version: "8.3" } });
    });
    wss = new WebSocketServer({ noServer: true });
    v6.on("upgrade", (req, socket, head) => {
      seen.push({ url: req.url, host: req.headers.host });
      wss.handleUpgrade(req, socket, head, (ws) => ws.send("hello"));
    });
    await new Promise<void>((r) => v6.listen(0, "::1", r));
    v6port = (v6.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    v6.closeAllConnections();
    await new Promise<void>((r) => v6.close(() => r()));
  });

  // A learned fallback: pinned on its fingerprint, addressed by its corosync IPv6.
  const v6transport = () =>
    createHttpsTransport({ address: "::1", port: v6port, tokenId: "a@pve!x", secret: "s3cret", tlsFingerprint: fp() });

  it("reaches REST and websocket endpoints on an IPv6 fallback", async () => {
    seen.length = 0;
    await expect(v6transport().request("GET", "/version")).resolves.toEqual({ version: "8.3" });
    const ws = await v6transport().openWebSocket("/nodes/n1/vncwebsocket?port=5900");
    expect(ws.readyState).toBe(1);
    ws.close();
    expect(seen).toEqual([
      { url: "/api2/json/version", host: `[::1]:${v6port}` },
      { url: "/api2/json/nodes/n1/vncwebsocket?port=5900", host: `[::1]:${v6port}` },
    ]);
  });
});
