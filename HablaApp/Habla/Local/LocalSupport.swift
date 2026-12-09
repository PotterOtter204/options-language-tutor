import Foundation

// Small helpers that reproduce the Python server's semantics on loose Foundation JSON
// ([String: Any] etc.): truthiness, number parsing, round(), repr() of a key, and json.dumps.

/// The error the local backend throws; `localizedDescription` is what the Python server put in {"error": ...}.
struct LocalAPIError: LocalizedError {
    let status: Int
    let message: String
    init(_ status: Int, _ message: String) {
        self.status = status
        self.message = message
    }
    var errorDescription: String? { message }

    /// Python's `KeyError` handler: 400 "missing or unknown: 'key'".
    static func missing(_ key: String) -> LocalAPIError { LocalAPIError(400, "missing or unknown: \(Py.repr(key))") }
}

/// Keys in insertion order, for files written the way Python's json.dumps writes a dict.
struct PyOrdered {
    var pairs: [(String, Any)]
    init(_ pairs: [(String, Any)]) { self.pairs = pairs }
}

enum Py {
    // MARK: value access

    static func isNull(_ v: Any?) -> Bool { v == nil || v is NSNull }

    /// Bool only when the value really is a JSON boolean (NSNumber 0/1 is not).
    static func bool(_ v: Any?) -> Bool? {
        guard let v, !(v is NSNull) else { return nil }
        if type(of: v) == Bool.self { return v as? Bool }
        if let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue }
        return nil
    }

    /// A JSON number (Python int/float; True/False count as 1/0 like Python's bool subclass).
    static func number(_ v: Any?) -> Double? {
        guard let v, !(v is NSNull) else { return nil }
        if v is String { return nil }
        if let n = v as? NSNumber { return n.doubleValue }
        return nil
    }

    static func int(_ v: Any?) -> Int? {
        guard let d = number(v), d.isFinite else { return nil }
        return Int(d.rounded(.towardZero))
    }

    static func isFloatNumber(_ n: NSNumber) -> Bool { CFNumberIsFloatType(n) }

    static func str(_ v: Any?) -> String? { v as? String }
    static func dict(_ v: Any?) -> [String: Any]? { v as? [String: Any] }
    static func array(_ v: Any?) -> [Any] { (v as? [Any]) ?? [] }
    static func strings(_ v: Any?) -> [String] { array(v).compactMap { $0 as? String } }

    /// Python's bool(x).
    static func truthy(_ v: Any?) -> Bool {
        guard let v, !(v is NSNull) else { return false }
        if let b = bool(v) { return b }
        if let n = v as? NSNumber { return n.doubleValue != 0 }
        if let s = v as? String { return !s.isEmpty }
        if let a = v as? [Any] { return !a.isEmpty }
        if let d = v as? [String: Any] { return !d.isEmpty }
        return true
    }

    /// Python's int(str): optional whitespace and sign, decimal digits (underscores between digits allowed).
    static func parseInt(_ s: String) -> Int? {
        var t = Substring(s.trimmingCharacters(in: .whitespacesAndNewlines))
        var neg = false
        if let f = t.first, f == "+" || f == "-" {
            neg = f == "-"
            t = t.dropFirst()
        }
        guard !t.isEmpty, t.first != "_", t.last != "_", !t.contains("__") else { return nil }
        let digits = t.replacingOccurrences(of: "_", with: "")
        guard !digits.isEmpty, digits.allSatisfy({ $0.isASCII && $0.isNumber }), let v = Int(digits) else { return nil }
        return neg ? -v : v
    }

    /// Python's xs[:n] (a negative n drops from the end).
    static func head<T>(_ xs: [T], _ n: Int) -> [T] {
        n >= 0 ? Array(xs.prefix(n)) : Array(xs.dropLast(min(-n, xs.count)))
    }

    /// Python's str.isdigit() for the ASCII digits the app sends.
    static func isDigits(_ s: String) -> Bool { !s.isEmpty && s.allSatisfy { $0.isASCII && $0.isNumber } }

    // MARK: numbers

    /// Python's round(x, n): correctly rounded on the exact binary value, ties to even.
    static func round(_ x: Double, _ n: Int) -> Double {
        guard x.isFinite else { return x }
        return Double(String(format: "%.\(n)f", x)) ?? x
    }

    /// Python's round(x) → int (ties to even).
    static func roundInt(_ x: Double) -> Int {
        guard x.isFinite else { return 0 }
        return Int(x.rounded(.toNearestOrEven))
    }

    // MARK: text

    /// Python's repr() of a str (used in KeyError messages).
    static func repr(_ s: String) -> String {
        let quote: Character = (s.contains("'") && !s.contains("\"")) ? "\"" : "'"
        var out = String(quote)
        for u in s.unicodeScalars {
            switch u {
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if Character(u) == quote {
                    out += "\\" + String(quote)
                } else if u.value < 0x20 || u.value == 0x7f {
                    out += String(format: "\\x%02x", u.value)
                } else {
                    out.unicodeScalars.append(u)
                }
            }
        }
        out.append(quote)
        return out
    }

    /// Python's str.isspace() for one code point (what str.split() splits on).
    static func isSpace(_ u: Unicode.Scalar) -> Bool {
        switch u.value {
        case 0x09...0x0D, 0x1C...0x20, 0x85, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000:
            return true
        default:
            return false
        }
    }

    /// Python's " ".join(text.split()).
    static func collapseSpaces(_ text: String) -> String {
        var words: [String] = []
        var cur = String.UnicodeScalarView()
        for u in text.unicodeScalars {
            if isSpace(u) {
                if !cur.isEmpty { words.append(String(cur)); cur = String.UnicodeScalarView() }
            } else {
                cur.append(u)
            }
        }
        if !cur.isEmpty { words.append(String(cur)) }
        return words.joined(separator: " ")
    }

    /// Python's s[:n] (code points).
    static func prefix(_ s: String, _ n: Int) -> String {
        var v = String.UnicodeScalarView()
        for (i, u) in s.unicodeScalars.enumerated() {
            if i >= n { break }
            v.append(u)
        }
        return String(v)
    }

    // MARK: time (local, like time.localtime)

    static func localTime(_ format: String, _ t: Double) -> String {
        var secs = time_t(t.rounded(.down))
        var tmv = tm()
        localtime_r(&secs, &tmv)
        var buf = [CChar](repeating: 0, count: 64)
        let n = strftime(&buf, buf.count, format, &tmv)
        return String(decoding: buf[0..<n].map { UInt8(bitPattern: $0) }, as: UTF8.self)
    }

    static func dayKey(_ t: Double) -> String { localTime("%Y-%m-%d", t) }

    // MARK: json.dumps(obj, ensure_ascii=False)

    static func dumps(_ v: Any?) -> String {
        var out = ""
        write(v, into: &out)
        return out
    }

    private static func write(_ v: Any?, into out: inout String) {
        guard let v, !(v is NSNull) else { out += "null"; return }
        if let o = v as? PyOrdered {
            out += "{"
            for (i, (k, val)) in o.pairs.enumerated() {
                if i > 0 { out += ", " }
                writeString(k, into: &out)
                out += ": "
                write(val, into: &out)
            }
            out += "}"
            return
        }
        if let b = bool(v) { out += b ? "true" : "false"; return }
        if let s = v as? String { writeString(s, into: &out); return }
        if let n = v as? NSNumber {
            if isFloatNumber(n) {
                let d = n.doubleValue
                if d.isNaN { out += "NaN" } else if d.isInfinite { out += d > 0 ? "Infinity" : "-Infinity" } else { out += "\(d)" }
            } else {
                out += "\(n.int64Value)"
            }
            return
        }
        if let a = v as? [Any] {
            out += "["
            for (i, x) in a.enumerated() {
                if i > 0 { out += ", " }
                write(x, into: &out)
            }
            out += "]"
            return
        }
        if let d = v as? [String: Any] {
            write(PyOrdered(d.keys.sorted().map { ($0, d[$0] as Any) }), into: &out)
            return
        }
        writeString("\(v)", into: &out)
    }

    private static func writeString(_ s: String, into out: inout String) {
        out += "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            default:
                if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
            }
        }
        out += "\""
    }

    /// JSON text for a settings value (any JSON fragment).
    static func encodeFragment(_ v: Any?) -> String {
        dumps(v)
    }

    static func decodeFragment(_ s: String) -> Any? {
        guard let data = s.data(using: .utf8) else { return nil }
        return try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    }
}
