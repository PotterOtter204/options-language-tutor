// Text helpers ported from app/asr_lfm.py: `_norm_text`, `_letters`, `_line_bodies`,
// `_line_variants`.

import Foundation

enum TextVariants {
    private static func re(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
        // patterns are constants
        try! NSRegularExpression(pattern: pattern, options: options)
    }

    private static let wsRE = re(#"\s+"#)
    private static let normPunctRE = re(#"[¿¡.,;:!?…"«»()\-]+"#)
    private static let trailRE = re(#"\s*[.?!…]+\s*$"#)
    private static let invMarksRE = re(#"[¿¡]"#)
    private static let joinRE = re(#"\s*[.!?…]+\s+(\w)"#)
    private static let commaRE = re(#"\s*,\s*"#)

    static func sub(_ regex: NSRegularExpression, _ template: String, _ s: String) -> String {
        let ns = s as NSString
        return regex.stringByReplacingMatches(
            in: s, options: [], range: NSRange(location: 0, length: ns.length),
            withTemplate: NSRegularExpression.escapedTemplate(for: template))
    }

    /// Python `str.strip()` (whitespace only).
    static func strip(_ s: String) -> String {
        s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Loose equality key: case, punctuation and spacing ignored (accents kept).
    static func normText(_ text: String?) -> String {
        let low = (text ?? "").lowercased()
        return strip(sub(wsRE, " ", sub(normPunctRE, " ", low)))
    }

    static func letters(_ text: String?) -> Int {
        (text ?? "").reduce(0) { $0 + (($1.isLetter || $1.isNumber) ? 1 : 0) }
    }

    private static let acuteMap: [Character: Character] = [
        "á": "a", "é": "e", "í": "i", "ó": "o", "ú": "u", "ü": "u",
        "Á": "A", "É": "E", "Í": "I", "Ó": "O", "Ú": "U", "Ü": "U",
    ]

    static func stripAcute(_ s: String) -> String {
        String(s.map { acuteMap[$0] ?? $0 })
    }

    /// re.sub(re.escape(a), b, s, flags=re.IGNORECASE)
    private static func replaceIgnoringCase(_ s: String, _ a: String, _ b: String) -> String {
        let r = re(NSRegularExpression.escapedPattern(for: a), [.caseInsensitive])
        return sub(r, b, s)
    }

    /// re.sub(r"\s*[.!?…]+\s+(\w)", lambda m: ", " + m.group(1).lower(), s)
    private static func joinSentences(_ s: String) -> String {
        let ns = s as NSString
        let matches = joinRE.matches(in: s, range: NSRange(location: 0, length: ns.length))
        if matches.isEmpty { return s }
        var out = ""
        var last = 0
        for m in matches {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            out += ", " + ns.substring(with: m.range(at: 1)).lowercased()
            last = m.range.location + m.range.length
        }
        out += ns.substring(from: last)
        return out
    }

    /// Spellings of `line` without its final punctuation, most canonical first, and its
    /// natural ending.
    static func lineBodies(_ line: String, homophonePairs: [[String]]?) -> ([String], String) {
        let cleaned = sub(wsRE, " ", strip(line))
        if cleaned.isEmpty { return ([], ".") }
        var forms = [cleaned]
        if let pairs = homophonePairs {
            let low = cleaned.lowercased()
            for pair in pairs {
                guard pair.count >= 2 else { continue }
                let a = pair[0], b = pair[1]
                if a.isEmpty || b.isEmpty { continue }
                if low.contains(a.lowercased()) {
                    forms.append(replaceIgnoringCase(cleaned, a, b))
                } else if low.contains(b.lowercased()) {
                    forms.append(replaceIgnoringCase(cleaned, b, a))
                }
            }
        }
        let ending = cleaned.hasSuffix("?") ? "?" : cleaned.hasSuffix("!") ? "!" : "."

        var out: [String] = []
        var seen = Set<String>()
        func add(_ s0: String) {
            let s = strip(sub(wsRE, " ", s0))
            if !s.isEmpty && !seen.contains(s) {
                seen.insert(s)
                out.append(s)
            }
        }
        var primaries: [String] = []
        for form in forms.prefix(3) {
            let core = strip(sub(trailRE, "", form))
            if core.isEmpty { continue }
            let bare = strip(sub(invMarksRE, "", core))
            let joined = joinSentences(bare)
            for p in [core, bare, joined] where !p.isEmpty && !primaries.contains(p) {
                primaries.append(p)
            }
        }
        for p in primaries { add(p) }
        for p in primaries { add(sub(commaRE, " ", p)) }
        for p in out { add(stripAcute(p)) }
        return (out, ending)
    }

    /// Surface variants scored for one line, most canonical first.
    static func lineVariants(_ line: String, homophonePairs: [[String]]?) -> [String] {
        let (bodies, ending) = lineBodies(line, homophonePairs: homophonePairs)
        let endings: [String]
        switch ending {
        case "?": endings = ["?", "", "."]
        case "!": endings = ["!", ".", ""]
        default: endings = [".", "", "?", "!"]
        }
        var pairs: [(Int, Int, String)] = []
        for (bi, b) in bodies.prefix(12).enumerated() {
            for (ei, e) in endings.enumerated() { pairs.append((bi + ei, bi, b + e)) }
        }
        pairs.sort { l, r in
            if l.0 != r.0 { return l.0 < r.0 }
            if l.1 != r.1 { return l.1 < r.1 }
            return Array(l.2.unicodeScalars.map { $0.value }).lexicographicallyPrecedes(r.2.unicodeScalars.map { $0.value })
        }
        var seen = Set<String>()
        var out: [String] = []
        for (_, _, v) in pairs where !seen.contains(v) {
            seen.insert(v)
            out.append(v)
        }
        return out
    }
}
