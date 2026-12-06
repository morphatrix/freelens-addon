import { child, children, text, xmlEscape } from "../../common/xml";
import { propSet, retrieveAll } from "./inventory";

import type { VimCaller } from "./inventory";

/** Properties of one managed object, read on demand: path to the text of its `val` (a MoRef for reference values). */
export async function fetchProps(
  s: VimCaller,
  type: string,
  id: string,
  paths: string[],
): Promise<Map<string, string>> {
  const specSet =
    `<specSet>${propSet(type, paths)}` +
    `<objectSet><obj type="${xmlEscape(type)}">${xmlEscape(id)}</obj><skip>false</skip></objectSet></specSet>`;
  const out = new Map<string, string>();
  for (const o of await retrieveAll(s, specSet)) {
    for (const ps of children(o, "propSet")) {
      const name = text(ps, "name");
      const val = child(ps, "val");
      if (name && val) out.set(name, val.text.trim());
    }
  }
  return out;
}
