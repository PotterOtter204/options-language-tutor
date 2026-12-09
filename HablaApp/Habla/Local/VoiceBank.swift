import Foundation

/// Bundled TTS lines, rendered ahead of time by `scene_gen/render_voice.py` with OpenRouter
/// `google/gemini-3.8-flash-tts`. A line's file is `<voiceDirectory>/<key>.m4a` (or `.wav`; also
/// looked up under `Voice/`) with key = SHA-1 hex of "<model>|es|<voice>|" + t, where
/// t = " ".join(text.split())[:400]  (app/tts.py). Scenes not yet re-rendered still carry the older
/// Pocket TTS files, keyed "spanish|lola|" + t; those are the last fallback.
final class VoiceBank: @unchecked Sendable {
    let directory: URL?
    static let model = "google/gemini-3.8-flash-tts"
    static let language = "es"
    static let defaultVoice = "Aoede"
    static let maxChars = 400

    init(directory: URL?) {
        self.directory = directory
    }

    private static func normalized(_ text: String) -> String? {
        let t = Py.prefix(Py.collapseSpaces(text), maxChars)
        return t.isEmpty ? nil : t
    }

    /// The cache key for `text` spoken by `voice`, nil for a blank line.
    static func key(for text: String, voice: String = defaultVoice) -> String? {
        guard let t = normalized(text) else { return nil }
        return LocalSHA1.hex(Data("\(model)|\(language)|\(voice)|\(t)".utf8))
    }

    /// The Pocket TTS ("spanish" / "lola") key, for lines rendered before the switch.
    static func legacyKey(for text: String) -> String? {
        guard let t = normalized(text) else { return nil }
        return LocalSHA1.hex(Data("spanish|lola|\(t)".utf8))
    }

    /// Audio for `text`: the requested voice first, then the default voice, then the legacy voice.
    func voice(_ text: String, voice speakerVoice: String = VoiceBank.defaultVoice) -> Data? {
        guard let directory else { return nil }
        var keys: [String] = []
        if let k = VoiceBank.key(for: text, voice: speakerVoice) { keys.append(k) }
        if speakerVoice != VoiceBank.defaultVoice, let k = VoiceBank.key(for: text) { keys.append(k) }
        if let k = VoiceBank.legacyKey(for: text) { keys.append(k) }
        // The bundle may keep the files at its root or in a Voice/ folder
        for key in keys {
            for dir in [directory, directory.appendingPathComponent("Voice")] {
                for ext in ["m4a", "wav"] {
                    if let data = try? Data(contentsOf: dir.appendingPathComponent("\(key).\(ext)")) { return data }
                }
            }
        }
        return nil
    }
}

/// Minimal SHA-1 (only for cache keys; no CryptoKit dependency).
enum LocalSHA1 {
    static func hex(_ data: Data) -> String {
        digest(data).map { String(format: "%02x", $0) }.joined()
    }

    static func digest(_ data: Data) -> [UInt8] {
        var h0: UInt32 = 0x67452301, h1: UInt32 = 0xEFCDAB89, h2: UInt32 = 0x98BADCFE, h3: UInt32 = 0x10325476, h4: UInt32 = 0xC3D2E1F0
        var msg = [UInt8](data)
        let bitLen = UInt64(msg.count) * 8
        msg.append(0x80)
        while msg.count % 64 != 56 { msg.append(0) }
        for i in (0..<8).reversed() { msg.append(UInt8((bitLen >> (UInt64(i) * 8)) & 0xff)) }
        var w = [UInt32](repeating: 0, count: 80)
        for chunk in stride(from: 0, to: msg.count, by: 64) {
            for i in 0..<16 {
                let j = chunk + i * 4
                w[i] = UInt32(msg[j]) << 24 | UInt32(msg[j + 1]) << 16 | UInt32(msg[j + 2]) << 8 | UInt32(msg[j + 3])
            }
            for i in 16..<80 {
                let x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]
                w[i] = (x << 1) | (x >> 31)
            }
            var a = h0, b = h1, c = h2, d = h3, e = h4
            for i in 0..<80 {
                let f: UInt32, k: UInt32
                switch i {
                case 0..<20: f = (b & c) | (~b & d); k = 0x5A827999
                case 20..<40: f = b ^ c ^ d; k = 0x6ED9EBA1
                case 40..<60: f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC
                default: f = b ^ c ^ d; k = 0xCA62C1D6
                }
                let t = ((a << 5) | (a >> 27)) &+ f &+ e &+ k &+ w[i]
                e = d
                d = c
                c = (b << 30) | (b >> 2)
                b = a
                a = t
            }
            h0 = h0 &+ a; h1 = h1 &+ b; h2 = h2 &+ c; h3 = h3 &+ d; h4 = h4 &+ e
        }
        var out: [UInt8] = []
        for h in [h0, h1, h2, h3, h4] {
            out += [UInt8(h >> 24), UInt8((h >> 16) & 0xff), UInt8((h >> 8) & 0xff), UInt8(h & 0xff)]
        }
        return out
    }
}
