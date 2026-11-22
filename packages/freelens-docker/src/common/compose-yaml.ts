import type { ComposeService, ComposeValue } from "./types";

/** Shown in place of every environment value until the user reveals them. */
export const COMPOSE_ENV_MASK = "••••••";

const RESERVED = /^(?:true|false|yes|no|on|off|y|n|null|~)$/i;
const NUMBER = [
  /^[-+]?(?:\.\d+|\d[\d_]*(?:\.\d*)?)(?:[eE][-+]?\d+)?$/,
  /^0x[\da-f_]+$/i,
  /^0o[0-7_]+$/i,
  /^0b[01_]+$/i,
  /^[-+]?\.(?:inf|nan)$/i,
];
const SPECIAL_START = /^[-?:,[\]{}#&*!|>'"%@`]/;
/** Characters a plain scalar cannot hold: mapping colons, comments, control characters. */
const NEEDS_ESCAPE = /[:#\u0000-\u001f\u007f]/;

function needsQuotes(s: string): boolean {
  return (
    s === "" ||
    s !== s.trim() ||
    SPECIAL_START.test(s) ||
    NEEDS_ESCAPE.test(s) ||
    RESERVED.test(s) ||
    NUMBER.some((re) => re.test(s))
  );
}

/**
 * A scalar as YAML reads it back: a string is double-quoted (JSON escapes are valid YAML)
 * when it would otherwise be read as another type, a comment, a mapping or a sexagesimal number.
 */
export function yamlScalar(v: string | number | boolean): string {
  if (typeof v !== "string") return String(v);
  return needsQuotes(v) ? JSON.stringify(v) : v;
}

function isMap(v: ComposeValue): v is { [key: string]: ComposeValue } {
  return typeof v === "object" && !Array.isArray(v);
}

function isEmpty(v: ComposeValue): boolean {
  return Array.isArray(v) ? v.length === 0 : isMap(v) && Object.keys(v).length === 0;
}

/** A scalar or an empty collection, written on the line of its key or dash. */
function inline(v: ComposeValue): string {
  if (Array.isArray(v)) return "[]";
  if (isMap(v)) return "{}";
  return yamlScalar(v);
}

function writeValue(v: ComposeValue, indent: number, out: string[]): void {
  if (Array.isArray(v)) writeList(v, indent, out);
  else if (isMap(v)) writeMap(v, indent, out);
}

function writeMap(map: { [key: string]: ComposeValue }, indent: number, out: string[]): void {
  const pad = " ".repeat(indent);
  for (const [k, v] of Object.entries(map)) {
    const key = yamlScalar(k);
    if (typeof v === "object" && !isEmpty(v)) {
      out.push(`${pad}${key}:`);
      writeValue(v, indent + 2, out);
    } else {
      out.push(`${pad}${key}: ${inline(v)}`);
    }
  }
}

function writeList(list: ComposeValue[], indent: number, out: string[]): void {
  const pad = " ".repeat(indent);
  for (const item of list) {
    if (typeof item !== "object" || isEmpty(item)) {
      out.push(`${pad}- ${inline(item)}`);
      continue;
    }
    // The first line of the nested block goes on the dash line.
    const nested: string[] = [];
    writeValue(item, indent + 2, nested);
    out.push(`${pad}- ${nested[0]!.slice(indent + 2)}`, ...nested.slice(1));
  }
}

/** A YAML document of block mappings and sequences, ending with a newline. */
export function toYaml(doc: { [key: string]: ComposeValue }): string {
  const out: string[] = [];
  writeMap(doc, 0, out);
  return `${out.join("\n")}\n`;
}

/** The compose file of one service; environment values are masked unless `revealEnv`. */
export function composeYaml(service: ComposeService, revealEnv: boolean): string {
  const config = { ...service.config };
  const env = config.environment;
  if (!revealEnv && env !== undefined && isMap(env)) {
    config.environment = Object.fromEntries(Object.keys(env).map((k) => [k, COMPOSE_ENV_MASK]));
  }
  return toYaml({ services: { [service.name]: config } });
}
