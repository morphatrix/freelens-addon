/** Test-only helpers: certificates generated with openssl in a temp dir, a local https server and a zip writer. */
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const EC = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1"];

/** Self-signed CA, PEM cert and key read back from the temp dir. */
export function makeCa(dir: string, name: string): { cert: string; key: string } {
  const k = path.join(dir, `${name}.k`);
  const c = path.join(dir, `${name}.c`);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      ...EC,
      "-subj",
      `/CN=${name}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-keyout",
      k,
      "-out",
      c,
    ],
    { stdio: "ignore" },
  );
  return { cert: fs.readFileSync(c, "utf8"), key: fs.readFileSync(k, "utf8") };
}

/** Leaf for localhost signed by the given CA. */
export function makeLeaf(dir: string, ca: { cert: string; key: string }): { cert: string; key: string } {
  const caC = path.join(dir, "issuer.c");
  const caK = path.join(dir, "issuer.k");
  fs.writeFileSync(caC, ca.cert);
  fs.writeFileSync(caK, ca.key);
  const k = path.join(dir, "leaf.k");
  const csr = path.join(dir, "leaf.csr");
  const c = path.join(dir, "leaf.c");
  const ext = path.join(dir, "leaf.ext");
  fs.writeFileSync(ext, "subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n");
  execFileSync("openssl", ["req", ...EC.slice(0, 5), "-subj", "/CN=localhost", "-keyout", k, "-out", csr], {
    stdio: "ignore",
  });
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      caC,
      "-CAkey",
      caK,
      "-set_serial",
      "2",
      "-days",
      "1",
      "-extfile",
      ext,
      "-out",
      c,
    ],
    { stdio: "ignore" },
  );
  return { cert: fs.readFileSync(c, "utf8"), key: fs.readFileSync(k, "utf8") };
}

export type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

export interface TestServer {
  port: number;
  caPem: string;
  leafPem: string;
  fingerprint: string;
  dir: string;
  calls: () => number;
  resetCalls: () => void;
  bodies: string[];
  setHandler: (h: Handler) => void;
  close: () => Promise<void>;
}

/** Local https server on 127.0.0.1 with a CA-signed leaf for localhost. */
export async function startServer(): Promise<TestServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vim-test-"));
  const ca = makeCa(dir, "Test VMCA");
  const leaf = makeLeaf(dir, ca);
  let calls = 0;
  const bodies: string[] = [];
  let handler: Handler = (_req, res) => {
    res.writeHead(404);
    res.end();
  };
  const server = https.createServer({ cert: leaf.cert, key: leaf.key }, (req, res) => {
    calls++;
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      bodies.push(body);
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    caPem: ca.cert,
    leafPem: leaf.cert,
    fingerprint: new X509Certificate(leaf.cert).fingerprint256,
    dir,
    calls: () => calls,
    resetCalls: () => {
      calls = 0;
      bodies.length = 0;
    },
    bodies,
    setHandler: (h) => {
      handler = h;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const fixture = (name: string): string =>
  fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

export const xmlReply = (res: ServerResponse, status: number, xml: string, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "text/xml; charset=utf-8", ...headers });
  res.end(xml);
};

/** Builds a fault envelope like the vCenter does. */
export const faultXml = (type: string, faultstring: string, inner = ""): string =>
  `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body><soapenv:Fault><faultcode>ServerFaultCode</faultcode><faultstring>${faultstring}</faultstring><detail><${type}Fault xmlns="urn:vim25" xsi:type="${type}">${inner}</${type}Fault></detail></soapenv:Fault></soapenv:Body></soapenv:Envelope>`;

/** Minimal zip writer: stored (0) or deflate (8), no zip64. */
export function buildZip(entries: { name: string; data: Buffer; method?: 0 | 8 }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const method = e.method ?? 8;
    const comp = method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const name = Buffer.from(e.name, "utf8");
    const crc = zlib.crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp);
    centrals.push(ch, name);
    offset += lh.length + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
