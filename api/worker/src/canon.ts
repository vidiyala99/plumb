// Canonical JSON, hashes and ids, byte-for-byte equal to backend/common/canon.py
// (json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=False)).
// JSON.parse loses the int/float split ("0.0" -> 0), and Python hashes floats by repr, so request bodies are parsed
// with parseKeep(), which keeps every number token as a Num.

export class Num {
  constructor(public raw: string) {}
  get isInt(): boolean { return /^-?\d+$/.test(this.raw); }
  get value(): number { return Number(this.raw); }
}
export type J = null | boolean | string | number | Num | J[] | { [k: string]: J };
export type Obj = { [k: string]: J };

function setKey(o: Obj, k: string, v: J) {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }); // "__proto__" stays data
}

export function parseKeep(text: string): J {
  let i = 0;
  const fail = (what: string): never => { throw new SyntaxError(`invalid JSON at ${i}: ${what}`); };
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i])) i++; };
  const str = (): string => {
    if (text[i] !== '"') fail("expected string");
    let j = i + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
    if (j >= text.length) fail("unterminated string");
    const s = JSON.parse(text.slice(i, j + 1)) as string;
    i = j + 1;
    return s;
  };
  const num = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const val = (depth: number): J => {
    if (depth > 64) fail("nested too deep");
    ws();
    const c = text[i];
    if (c === "{") {
      i++; const o: Obj = {}; ws();
      if (text[i] === "}") { i++; return o; }
      for (;;) {
        ws(); const k = str(); ws();
        if (text[i++] !== ":") fail("expected :");
        setKey(o, k, val(depth + 1)); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i++] !== "}") fail("expected }");
        return o;
      }
    }
    if (c === "[") {
      i++; const a: J[] = []; ws();
      if (text[i] === "]") { i++; return a; }
      for (;;) {
        a.push(val(depth + 1)); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i++] !== "]") fail("expected ]");
        return a;
      }
    }
    if (c === '"') return str();
    for (const [w, v] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(w, i)) { i += w.length; return v; }
    }
    num.lastIndex = i;
    const m = num.exec(text);
    if (!m) fail("unexpected token");
    i += m![0].length;
    return new Num(m![0]);
  };
  const v = val(0); ws();
  if (i !== text.length) fail("trailing data");
  return v;
}

/** Python repr() of a float: shortest round-trip digits, positional for 1e-4 <= |x| < 1e16, else d.ddde-05. */
export function pyFloat(x: number): string {
  if (!Number.isFinite(x)) throw new RangeError("not a JSON number");
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mant, e] = x.toExponential().split("e");
  const exp = Number(e), neg = mant.startsWith("-");
  const digits = mant.replace("-", "").replace(".", "");
  let out: string;
  if (exp >= -4 && exp < 16) {
    if (exp < 0) out = "0." + "0".repeat(-exp - 1) + digits;
    else if (digits.length > exp + 1) out = digits.slice(0, exp + 1) + "." + digits.slice(exp + 1);
    else out = digits + "0".repeat(exp + 1 - digits.length) + ".0";
  } else {
    out = digits[0] + (digits.length > 1 ? "." + digits.slice(1) : "") + "e" + (exp < 0 ? "-" : "+") +
      String(Math.abs(exp)).padStart(2, "0");
  }
  return (neg ? "-" : "") + out;
}

/** Python round(x, nd): the nearest value to the double's exact decimal expansion; exact ties go to even. */
export function pyRound(x: number, nd = 0): number {
  const exact = Math.abs(x).toFixed(Math.min(100, nd + 60)); // toFixed expands the binary value exactly to that many places
  const [whole, frac] = exact.split(".");
  if (/^50*$/.test(frac.slice(nd))) {
    const kept = whole + frac.slice(0, nd), down = Number(whole + "." + frac.slice(0, nd));
    const v = Number(kept.at(-1)) % 2 === 0 ? down : down + 10 ** -nd;
    return Math.sign(x) * Number(v.toFixed(nd));
  }
  return Number(x.toFixed(nd));
}

/** Python f"{x:.1f}". */
export const fmt1 = (x: number) => pyRound(x, 1).toFixed(1);

export function canonical(v: J | undefined): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "string") return JSON.stringify(v);
  if (v instanceof Num) return v.isInt ? v.raw : pyFloat(v.value);
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : pyFloat(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}

export function plain(v: J): any {
  if (v instanceof Num) return v.value;
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") {
    const o: any = {};
    for (const k of Object.keys(v)) setKey(o, k, plain(v[k]));
    return o;
  }
  return v;
}

export async function sha(v: J | string): Promise<string> {
  const text = typeof v === "string" ? v : canonical(v);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function contentHash(row: Obj): Promise<string> {
  const rest: Obj = {};
  for (const k of Object.keys(row)) if (k !== "id" && k !== "content_hash") setKey(rest, k, row[k]);
  return "sha256:" + (await sha(rest));
}

export async function eventId(row: any): Promise<string> {
  const s = row.source;
  return "ev_" + (await sha([s.system, s.source_ref, row.raw.unit, row.raw.row_hash, row.mapping_version])).slice(0, 20);
}

export async function ruleId(rule: J): Promise<string> {
  return "rule_" + (await sha(rule)).slice(0, 16);
}

/** "YYYY-MM-DDTHH:MM:SSZ", the log's one time format. */
export function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function ms(ts: string): number {
  return Date.parse(ts);
}

/** finish(): id + content_hash on a row we build (playground run, label), as connectors.finish does. */
export async function finish(row: Obj, id: string): Promise<Obj> {
  return { id, content_hash: await contentHash(row), ...row };
}

/** HMAC-SHA256 hex of text under a workspace secret (trace ids: not computable from an email without the secret). */
export async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
export async function hmacHex(key: CryptoKey, text: string): Promise<string> {
  const buf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Python json.dumps(v, ensure_ascii=False) with default separators (", ", ": "): the stub judge reads its inputs as text. */
export function pyDumps(v: J | undefined): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "string") return JSON.stringify(v);
  if (v instanceof Num) return v.isInt ? v.raw : pyFloat(v.value);
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : pyFloat(v);
  if (Array.isArray(v)) return "[" + v.map(pyDumps).join(", ") + "]";
  return "{" + Object.keys(v).map((k) => JSON.stringify(k) + ": " + pyDumps(v[k])).join(", ") + "}";
}

/** HubSpot times: ISO with milliseconds, or epoch ms (hs_timestamp on some reads); the log keeps whole seconds. */
export const hubTs = (t: unknown): string | null =>
  !t ? null : /^\d+$/.test(String(t)) ? iso(Math.floor(Number(t) / 1000) * 1000) : String(t).slice(0, 19) + "Z";
