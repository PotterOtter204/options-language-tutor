//
//  LineForms.swift
//  QwenASR
//
//  Surface forms of expected lines in Qwen3-ASR's own output style. Port of `_cap`,
//  `_homophone_forms`, `_line_forms`, `_surface_variants` and `_bodies` of app/asr_qwen.py.
//

import Foundation

// MARK: - Python-like regex helpers (NSRegularExpression on UTF-16, Unicode-aware)

final class PyRegex {
    private static var cache: [String: NSRegularExpression] = [:]
    private static let lock = NSLock()

    static func re(_ pattern: String, ignoreCase: Bool = false) -> NSRegularExpression {
        let key = (ignoreCase ? "i:" : "s:") + pattern
        lock.lock(); defer { lock.unlock() }
        if let r = cache[key] { return r }
        let r = try! NSRegularExpression(pattern: pattern, options: ignoreCase ? [.caseInsensitive] : [])
        cache[key] = r
        return r
    }

    /// re.sub(pattern, repl, s) with a literal replacement.
    static func sub(_ pattern: String, _ repl: String, _ s: String, ignoreCase: Bool = false) -> String {
        let ns = s as NSString
        return re(pattern, ignoreCase: ignoreCase).stringByReplacingMatches(
            in: s, range: NSRange(location: 0, length: ns.length),
            withTemplate: NSRegularExpression.escapedTemplate(for: repl))
    }

    /// re.sub(pattern, fn, s).
    static func sub(_ pattern: String, _ s: String, _ fn: (NSTextCheckingResult, NSString) -> String) -> String {
        let ns = s as NSString
        let matches = re(pattern).matches(in: s, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return s }
        var out = ""
        var last = 0
        for m in matches {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            out += fn(m, ns)
            last = m.range.location + m.range.length
        }
        out += ns.substring(from: last)
        return out
    }

    /// re.search(pattern, s) -> matched text.
    static func search(_ pattern: String, _ s: String) -> String? {
        let ns = s as NSString
        guard let m = re(pattern).firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return ns.substring(with: m.range)
    }
}

extension String {
    /// Python `str.strip()` (Unicode whitespace).
    var pyStrip: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    /// Python `str.split()` (runs of whitespace, no empty parts).
    var pySplit: [String] { split(whereSeparator: { $0.isWhitespace }).map(String.init) }
}

/// Python `list(dict.fromkeys(xs))`.
func uniqued<T: Hashable>(_ xs: [T]) -> [T] {
    var seen = Set<T>()
    return xs.filter { seen.insert($0).inserted }
}

// MARK: - Forms

enum LineForms {
    static func cap(_ s: String) -> String {
        guard let i = s.firstIndex(where: { $0.isLetter }) else { return s }
        return String(s[..<i]) + String(s[i]).uppercased() + String(s[s.index(after: i)...])
    }

    static func homophoneForms(_ cleaned: String, _ pairs: [[String]]?) -> [String] {
        var forms = [cleaned]
        let low = cleaned.lowercased()
        for pair in pairs ?? [] {
            guard pair.count >= 2 else { continue }
            let a = pair[0], b = pair[1]
            if a.isEmpty || b.isEmpty { continue }
            if low.contains(a.lowercased()) {
                forms.append(PyRegex.sub(NSRegularExpression.escapedPattern(for: a), b, cleaned, ignoreCase: true))
            } else if low.contains(b.lowercased()) {
                forms.append(PyRegex.sub(NSRegularExpression.escapedPattern(for: b), a, cleaned, ignoreCase: true))
            }
        }
        return Array(uniqued(forms).prefix(3))
    }

    /// (primary, extra) — see `_line_forms`.
    static func lineForms(_ line: String, _ pairs: [[String]]? = nil) -> (primary: [String], extra: [String]) {
        let cleaned = PyRegex.sub(#"\s+"#, " ", line.pyStrip)
        if cleaned.isEmpty { return ([], []) }
        var primary: [String] = []
        var extra: [String] = []
        for form in homophoneForms(cleaned, pairs) {
            let plain = PyRegex.sub("[¿¡]", "", form).pyStrip
            var end = "."
            if let m = PyRegex.search(#"[.?!…]+$"#, plain), let first = m.first { end = String(first) }
            if end == "…" { end = "." }
            let core = cap(PyRegex.sub(#"[\s.?!…,;:]+$"#, "", plain))
            if core.isEmpty { continue }
            let noComma = PyRegex.sub(#"\s*,\s*"#, " ", core)
            let split = PyRegex.sub(#",\s+(\S)"#, core) { m, ns in ". " + ns.substring(with: m.range(at: 1)).uppercased() }
            primary.append(core + end)
            extra += [noComma + end, split + end]
            if end != "." { extra += [core + ".", noComma + "."] }
            let authored = cap(form)
            extra.append(PyRegex.search(#"[.?!]$"#, authored) != nil ? authored : authored + ".")
        }
        primary = uniqued(primary)
        extra = uniqued(extra).filter { !primary.contains($0) }
        return (primary, extra)
    }

    static func surfaceVariants(_ line: String, _ pairs: [[String]]? = nil, maxVariants: Int = 8) -> [String] {
        let (p, e) = lineForms(line, pairs)
        return Array((p + e).prefix(maxVariants))
    }

    /// Punctuation-free-ending forms for live prefix scoring (with and without commas).
    static func bodies(_ line: String, _ pairs: [[String]]? = nil, maxBodies: Int = 2) -> [String] {
        var out: [String] = []
        for form in surfaceVariants(line, pairs) {
            let body = PyRegex.sub(#"[\s.?!…]+$"#, "", form)
            if !body.isEmpty && !body.contains("¿") && !body.contains("¡") && !out.contains(body) {
                out.append(body)
            }
        }
        return Array(out.prefix(maxBodies))
    }
}
