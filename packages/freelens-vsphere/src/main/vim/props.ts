import { child, children, text, xmlEscape } from "../../common/xml";
import { propSet, retrieveAll } from "./inventory";

import type { XmlNode } from "../../common/xml";
import type { VimCaller } from "./inventory";

/** Same read as fetchProps, but keeps each `val` as a parsed node (arrays and structures such as hardware devices). */
export async function fetchPropNodes(
  s: VimCaller,
  type: string,
  id: string,
  paths: string[],
): Promise<Map<string, XmlNode>> {
  const specSet =
    `<specSet>${propSet(type, paths)}` +
    `<objectSet><obj type="${xmlEscape(type)}">${xmlEscape(id)}</obj><skip>false</skip></objectSet></specSet>`;
  const out = new Map<string, XmlNode>();
  for (const o of await retrieveAll(s, specSet)) {
    for (const ps of children(o, "propSet")) {
      const name = text(ps, "name");
      const val = child(ps, "val");
      if (name && val) out.set(name, val);
    }
  }
  return out;
}

/** Properties of one managed object, read on demand: path to the text of its `val`, trimmed except for the paths in `raw`. */
export async function fetchProps(
  s: VimCaller,
  type: string,
  id: string,
  paths: string[],
  raw: ReadonlySet<string> = new Set(),
): Promise<Map<string, string>> {
  const specSet =
    `<specSet>${propSet(type, paths)}` +
    `<objectSet><obj type="${xmlEscape(type)}">${xmlEscape(id)}</obj><skip>false</skip></objectSet></specSet>`;
  const out = new Map<string, string>();
  for (const o of await retrieveAll(s, specSet)) {
    for (const ps of children(o, "propSet")) {
      const name = text(ps, "name");
      const val = child(ps, "val");
      if (name && val) out.set(name, raw.has(name) ? val.text : val.text.trim());
    }
  }
  return out;
}
