// Small helpers that reproduce the Python server's semantics on loose JSON (plain objects and
// arrays): truthiness, number parsing, round(), repr() of a key, and json.dumps.
//
// Strings are handled by code point (as Python does), never by UTF-16 unit.

import { LocalAPIError } from "../errors.js";

export { LocalAPIError };

/** Python's `KeyError` handler: 400 "missing or unknown: 'key'". */
export function missing(key) {
  return new LocalAPIError(400, `missing or unknown: ${Py.repr(key)}`);
}
if (typeof LocalAPIError.missing !== "function") LocalAPIError.missing = missing;

/** Keys in insertion order, for files written the way Python's json.dumps writes a dict.
 *  `pairs`: an array of [key, value]. */
export class PyOrdered {
  constructor(pairs) {
    this.pairs = pairs;
  }
}

const isDict = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof PyOrdered)
  && !ArrayBuffer.isView(v) && !(v instanceof Set) && !(v instanceof Map);

// Python's str.isspace() for one code point (what str.split() splits on).
function isSpaceCode(c) {
  return (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x20) || c === 0x85 || c === 0xa0 || c === 0x1680
    || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000;
}

// Foundation's whitespacesAndNewlines: Unicode Z*, U+0009–U+000D and U+0085.
const TRIM = /^[\t-\r\u0085\p{Z}]+|[\t-\r\u0085\p{Z}]+$/gu;

const INT64_MAX = 9223372036854775807n;

// Shortest round-trip digits of a finite, non-zero double: { digits, exp } with value = 0.d1d2… × 10^exp.
function shortestDigits(x) {
  const s = Math.abs(x).toExponential(); // "d.ddde±n", shortest round-trip digits
  const [mant, e] = s.split("e");
  const digits = mant.replace(".", "");
  return { digits, exp: parseInt(e, 10) };
}

/** repr() of a float, as Python (and Foundation's Double description) prints it. */
function floatRepr(d) {
  if (Number.isNaN(d)) return "NaN";
  if (!Number.isFinite(d)) return d > 0 ? "Infinity" : "-Infinity";
  if (d === 0) return Object.is(d, -0) ? "-0.0" : "0.0";
  const sign = d < 0 ? "-" : "";
  const { digits, exp } = shortestDigits(d);
  if (exp >= -5 + 1 && exp < 16) {
    // Fixed notation with at least one digit after the point
    if (exp >= 0) {
      const intPart = digits.length > exp + 1 ? digits.slice(0, exp + 1) : digits.padEnd(exp + 1, "0");
      const frac = digits.length > exp + 1 ? digits.slice(exp + 1) : "0";
      return `${sign}${intPart}.${frac}`;
    }
    return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  }
  const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  const es = Math.abs(exp) < 10 ? `0${Math.abs(exp)}` : `${Math.abs(exp)}`;
  return `${sign}${mant}e${exp < 0 ? "-" : "+"}${es}`;
}

// strftime for the fields the app uses, in local time.
function strftime(format, date) {
  const p2 = (n) => String(n).padStart(2, "0");
  return format.replace(/%([YmdHMS%])/g, (_, c) => {
    switch (c) {
      case "Y": return String(date.getFullYear()).padStart(4, "0");
      case "m": return p2(date.getMonth() + 1);
      case "d": return p2(date.getDate());
      case "H": return p2(date.getHours());
      case "M": return p2(date.getMinutes());
      case "S": return p2(date.getSeconds());
      default: return "%";
    }
  });
}

// Compare two strings by code point (Swift's String ordering for the keys the app uses).
function codePointLess(a, b) {
  const x = [...a], y = [...b];
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const p = x[i].codePointAt(0), q = y[i].codePointAt(0);
    if (p !== q) return p < q;
  }
  return x.length < y.length;
}

function writeString(s, out) {
  out.push('"');
  for (const ch of s) {
    const c = ch.codePointAt(0);
    switch (ch) {
      case '"': out.push('\\"'); break;
      case "\\": out.push("\\\\"); break;
      case "\n": out.push("\\n"); break;
      case "\r": out.push("\\r"); break;
      case "\t": out.push("\\t"); break;
      case "\b": out.push("\\b"); break;
      case "\f": out.push("\\f"); break;
      default:
        if (c < 0x20) out.push("\\u" + c.toString(16).padStart(4, "0"));
        else out.push(ch);
    }
  }
  out.push('"');
}

function write(v, out) {
  if (v === null || v === undefined) { out.push("null"); return; }
  if (v instanceof PyOrdered) {
    out.push("{");
    v.pairs.forEach(([k, val], i) => {
      if (i > 0) out.push(", ");
      writeString(String(k), out);
      out.push(": ");
      write(val, out);
    });
    out.push("}");
    return;
  }
  if (typeof v === "boolean") { out.push(v ? "true" : "false"); return; }
  if (typeof v === "string") { writeString(v, out); return; }
  if (typeof v === "number") {
    out.push(Py.isFloatNumber(v) ? floatRepr(v) : String(v));
    return;
  }
  if (typeof v === "bigint") { out.push(String(v)); return; }
  if (Array.isArray(v)) {
    out.push("[");
    v.forEach((x, i) => {
      if (i > 0) out.push(", ");
      write(x, out);
    });
    out.push("]");
    return;
  }
  if (isDict(v)) {
    const keys = Object.keys(v).sort((a, b) => (codePointLess(a, b) ? -1 : codePointLess(b, a) ? 1 : 0));
    write(new PyOrdered(keys.map((k) => [k, v[k]])), out);
    return;
  }
  writeString(String(v), out);
}

export class Py {
  // MARK: value access

  static isNull(v) { return v === null || v === undefined; }

  /** Bool only when the value really is a JSON boolean (a number 0/1 is not). */
  static bool(v) { return typeof v === "boolean" ? v : null; }

  /** A JSON number (Python int/float; true/false count as 1/0 like Python's bool subclass). */
  static number(v) {
    if (typeof v === "number") return v;
    if (typeof v === "boolean") return v ? 1 : 0;
    return null;
  }

  static int(v) {
    const d = Py.number(v);
    if (d === null || !Number.isFinite(d)) return null;
    return Math.trunc(d) + 0; // never -0
  }

  /** repr() of a float (Python), which is also how a Double prints in text ("2.0", "1e-05"). */
  static floatRepr(d) { return floatRepr(d); }

  /** Whether a number is a float in the Python sense. Numbers carry no int/float distinction here:
   *  an integral value (within ±2^53, and not -0) counts as an int. */
  static isFloatNumber(n) { return !(Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER && !Object.is(n, -0)); }

  static str(v) { return typeof v === "string" ? v : null; }
  static dict(v) { return isDict(v) ? v : null; }
  static array(v) { return Array.isArray(v) ? v : []; }
  static strings(v) { return Py.array(v).filter((x) => typeof x === "string"); }

  /** Python's bool(x). */
  static truthy(v) {
    if (v === null || v === undefined) return false;
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    if (typeof v === "string") return v.length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (v instanceof Set || v instanceof Map) return v.size > 0;
    if (isDict(v)) return Object.keys(v).length > 0;
    return true;
  }

  /** Python's int(str): optional whitespace and sign, decimal digits (underscores between digits allowed). */
  static parseInt(s) {
    let t = String(s).replace(TRIM, "");
    let neg = false;
    if (t[0] === "+" || t[0] === "-") {
      neg = t[0] === "-";
      t = t.slice(1);
    }
    if (t === "" || t[0] === "_" || t[t.length - 1] === "_" || t.includes("__")) return null;
    const digits = t.replaceAll("_", "");
    if (digits === "" || !/^[0-9]+$/.test(digits)) return null;
    const big = BigInt(digits);
    if (big > INT64_MAX) return null;
    const v = Number(big);
    return neg ? -v : v;
  }

  /** Python's xs[:n] (a negative n drops from the end). */
  static head(xs, n) {
    return n >= 0 ? xs.slice(0, n) : xs.slice(0, xs.length - Math.min(-n, xs.length));
  }

  /** Python's str.isdigit() for the ASCII digits the app sends. */
  static isDigits(s) { return typeof s === "string" && /^[0-9]+$/.test(s); }

  // MARK: numbers

  /** Python's round(x, n): correctly rounded on the exact binary value, ties to even. */
  static round(x, n) {
    if (!Number.isFinite(x)) return x;
    if (x === 0) return x;
    // x = m · 2^e exactly
    const buf = new DataView(new ArrayBuffer(8));
    buf.setFloat64(0, x);
    const hi = buf.getUint32(0), lo = buf.getUint32(4);
    const neg = hi >>> 31 === 1;
    const bexp = (hi >>> 20) & 0x7ff;
    let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
    let e;
    if (bexp === 0) e = -1074;
    else { m |= 1n << 52n; e = bexp - 1075; }
    const scale = 10n ** BigInt(n);
    let q;
    if (e >= 0) {
      q = (m << BigInt(e)) * scale;
    } else {
      const num = m * scale;
      const k = BigInt(-e);
      q = num >> k;
      const rem = num - (q << k);
      const half = 1n << (k - 1n);
      if (rem > half || (rem === half && (q & 1n) === 1n)) q += 1n;
    }
    let digits = q.toString();
    if (n > 0) {
      digits = digits.padStart(n + 1, "0");
      digits = `${digits.slice(0, digits.length - n)}.${digits.slice(digits.length - n)}`;
    }
    const v = Number((neg ? "-" : "") + digits);
    return Number.isNaN(v) ? x : v;
  }

  /** Python's round(x) → int (ties to even). */
  static roundInt(x) {
    if (!Number.isFinite(x)) return 0;
    const f = Math.floor(x);
    const diff = x - f;
    let r;
    if (diff > 0.5) r = f + 1;
    else if (diff < 0.5) r = f;
    else r = f % 2 === 0 ? f : f + 1;
    return r + 0;
  }

  // MARK: text

  /** Python's repr() of a str (used in KeyError messages). */
  static repr(s) {
    s = String(s);
    const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
    let out = quote;
    for (const ch of s) {
      const c = ch.codePointAt(0);
      switch (ch) {
        case "\\": out += "\\\\"; break;
        case "\n": out += "\\n"; break;
        case "\r": out += "\\r"; break;
        case "\t": out += "\\t"; break;
        default:
          if (ch === quote) out += "\\" + quote;
          else if (c < 0x20 || c === 0x7f) out += "\\x" + c.toString(16).padStart(2, "0");
          else out += ch;
      }
    }
    return out + quote;
  }

  /** Python's str.isspace() for one code point (a one-character string, or a number). */
  static isSpace(u) {
    return isSpaceCode(typeof u === "number" ? u : String(u).codePointAt(0));
  }

  /** Python's " ".join(text.split()). */
  static collapseSpaces(text) {
    const words = [];
    let cur = "";
    for (const ch of String(text)) {
      if (isSpaceCode(ch.codePointAt(0))) {
        if (cur) { words.push(cur); cur = ""; }
      } else {
        cur += ch;
      }
    }
    if (cur) words.push(cur);
    return words.join(" ");
  }

  /** Python's s[:n] (code points). */
  static prefix(s, n) {
    let out = "", i = 0;
    for (const ch of String(s)) {
      if (i >= n) break;
      out += ch;
      i++;
    }
    return out;
  }

  // MARK: time (local, like time.localtime)

  static localTime(format, t) {
    return strftime(format, new Date(Math.floor(t) * 1000));
  }

  static dayKey(t) { return Py.localTime("%Y-%m-%d", t); }

  // MARK: json.dumps(obj, ensure_ascii=False)

  static dumps(v) {
    const out = [];
    write(v, out);
    return out.join("");
  }

  /** JSON text for a settings value (any JSON fragment). */
  static encodeFragment(v) { return Py.dumps(v); }

  static decodeFragment(s) {
    if (typeof s !== "string") return null;
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  }
}
