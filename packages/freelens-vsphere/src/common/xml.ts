/** Minimal XML escaper and parser (no dependency, no DTD, no external entity). */

export interface XmlNode {
  /** Local name, namespace prefix removed. */
  name: string;
  /** Attributes by local name; xsi:type is stored as xsiType; xmlns declarations are dropped. */
  attrs: Record<string, string>;
  children: XmlNode[];
  /** Direct text content, entities decoded, CDATA included, not trimmed. */
  text: string;
}

const MAX_SIZE = 32 * 1024 * 1024;
const MAX_DEPTH = 256;
const NAME_START = /[A-Za-z_:À-￿]/;
const NAME_CHAR = /[A-Za-z0-9_:.\-·À-￿]/;
const WS = /[ \t\r\n]/;
const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

const fail = (msg = "xml invalide"): never => {
  throw new Error(msg);
};

const isXmlCodePoint = (c: number): boolean =>
  c === 0x9 ||
  c === 0xa ||
  c === 0xd ||
  (c >= 0x20 && c <= 0xd7ff) ||
  (c >= 0xe000 && c <= 0xfffd) ||
  (c >= 0x10000 && c <= 0x10ffff);

/** Escapes & < > " ' TAB LF and CR (safe in text and attribute values); throws on characters not allowed in XML 1.0 (never echoes the input). */
export const xmlEscape = (s: string): string => {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.codePointAt(i)!;
    if (c > 0xffff) i++;
    if (!isXmlCodePoint(c)) throw new Error("caractere interdit");
    switch (c) {
      case 0x26:
        out += "&amp;";
        break;
      case 0x3c:
        out += "&lt;";
        break;
      case 0x3e:
        out += "&gt;";
        break;
      case 0x22:
        out += "&quot;";
        break;
      case 0x27:
        out += "&apos;";
        break;
      case 0x9:
        out += "&#9;";
        break;
      case 0xa:
        out += "&#10;";
        break;
      case 0xd:
        out += "&#13;";
        break;
      default:
        out += String.fromCodePoint(c);
    }
  }
  return out;
};

const decode = (s: string): string => {
  if (!s.includes("&")) return s;
  return s.replace(/&([^;&<]*);?/g, (m, body: string) => {
    if (!m.endsWith(";")) return fail();
    const named = NAMED_ENTITIES[body];
    if (named !== undefined && Object.hasOwn(NAMED_ENTITIES, body)) return named;
    const num = /^#(?:x([0-9A-Fa-f]{1,6})|([0-9]{1,7}))$/.exec(body);
    if (!num) return fail();
    const cp = num[1] !== undefined ? Number.parseInt(num[1], 16) : Number.parseInt(num[2], 10);
    if (!isXmlCodePoint(cp)) return fail();
    return String.fromCodePoint(cp);
  });
};

const localName = (qname: string): string => qname.slice(qname.lastIndexOf(":") + 1);

export const parseXml = (s: string): XmlNode => {
  if (typeof s !== "string") return fail();
  if (s.length > MAX_SIZE) return fail("xml trop grand");

  const n = s.length;
  let i = 0;
  let root: XmlNode | undefined;
  const stack: { node: XmlNode; qname: string; parts: string[] }[] = [];

  const readName = (): string => {
    const start = i;
    if (i >= n || !NAME_START.test(s[i])) return fail();
    i++;
    while (i < n && NAME_CHAR.test(s[i])) i++;
    return s.slice(start, i);
  };
  const skipWs = (): void => {
    while (i < n && WS.test(s[i])) i++;
  };

  while (i < n) {
    if (s[i] !== "<") {
      let end = s.indexOf("<", i);
      if (end < 0) end = n;
      const raw = s.slice(i, end);
      i = end;
      if (stack.length === 0) {
        if (/[^ \t\r\n]/.test(raw)) fail();
      } else {
        stack[stack.length - 1].parts.push(decode(raw));
      }
      continue;
    }
    if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i + 4);
      if (end < 0) return fail();
      i = end + 3;
    } else if (s.startsWith("<![CDATA[", i)) {
      if (stack.length === 0) return fail();
      const end = s.indexOf("]]>", i + 9);
      if (end < 0) return fail();
      stack[stack.length - 1].parts.push(s.slice(i + 9, end));
      i = end + 3;
    } else if (s.startsWith("<!", i)) {
      if (/^<!doctype/i.test(s.slice(i, i + 9))) return fail("doctype refuse");
      return fail();
    } else if (s.startsWith("<?", i)) {
      const end = s.indexOf("?>", i + 2);
      if (end < 0) return fail();
      i = end + 2;
    } else if (s.startsWith("</", i)) {
      i += 2;
      const qname = readName();
      skipWs();
      if (s[i] !== ">") return fail();
      i++;
      const top = stack.pop();
      if (!top || top.qname !== qname) return fail();
      top.node.text = top.parts.join("");
    } else {
      i++;
      const qname = readName();
      const attrs: Record<string, string> = Object.create(null);
      let selfClose = false;
      for (;;) {
        const before = i;
        skipWs();
        if (i >= n) return fail();
        if (s[i] === ">") {
          i++;
          break;
        }
        if (s[i] === "/") {
          if (s[i + 1] !== ">") return fail();
          i += 2;
          selfClose = true;
          break;
        }
        if (i === before) return fail();
        const aq = readName();
        skipWs();
        if (s[i] !== "=") return fail();
        i++;
        skipWs();
        const quote = s[i];
        if (quote !== '"' && quote !== "'") return fail();
        const end = s.indexOf(quote, i + 1);
        if (end < 0) return fail();
        const rawVal = s.slice(i + 1, end);
        if (rawVal.includes("<")) return fail();
        i = end + 1;
        if (aq === "xmlns" || aq.startsWith("xmlns:")) continue;
        const key = aq === "xsi:type" ? "xsiType" : localName(aq);
        if (key in attrs) return fail();
        attrs[key] = decode(rawVal);
      }
      const node: XmlNode = { name: localName(qname), attrs, children: [], text: "" };
      const parent = stack[stack.length - 1];
      if (parent) parent.node.children.push(node);
      else if (root) return fail();
      else root = node;
      if (!selfClose) {
        if (stack.length >= MAX_DEPTH) return fail("xml trop profond");
        stack.push({ node, qname, parts: [] });
      }
    }
  }
  if (stack.length > 0 || !root) return fail();
  return root;
};

export const children = (n: XmlNode, name: string): XmlNode[] => n.children.filter((c) => c.name === name);
export const child = (n: XmlNode, name: string): XmlNode | undefined => n.children.find((c) => c.name === name);
export const text = (n: XmlNode, name: string): string | undefined => child(n, name)?.text;
