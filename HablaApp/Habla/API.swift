import Foundation

/// Loose JSON value. The server's payloads are deep and still changing, so the app reads them by key.
enum JSON {
    case null
    case bool(Bool)
    case num(Double)
    case str(String)
    case arr([JSON])
    case obj([String: JSON])

    init(_ any: Any?) {
        switch any {
        case let n as NSNumber:
            self = CFGetTypeID(n) == CFBooleanGetTypeID() ? .bool(n.boolValue) : .num(n.doubleValue)
        case let s as String: self = .str(s)
        case let a as [Any]: self = .arr(a.map(JSON.init))
        case let d as [String: Any]: self = .obj(d.mapValues(JSON.init))
        default: self = .null
        }
    }

    subscript(key: String) -> JSON {
        if case .obj(let d) = self { return d[key] ?? .null }
        return .null
    }

    subscript(index: Int) -> JSON {
        if case .arr(let a) = self, a.indices.contains(index) { return a[index] }
        return .null
    }

    var exists: Bool { if case .null = self { return false } else { return true } }
    var string: String? { if case .str(let s) = self { return s } else { return nil } }
    var double: Double? { if case .num(let n) = self { return n } else { return nil } }
    var int: Int? { double.map { Int($0) } }
    var bool: Bool? {
        switch self {
        case .bool(let b): return b
        case .num(let n): return n != 0
        default: return nil
        }
    }
    var array: [JSON] { if case .arr(let a) = self { return a } else { return [] } }
    var dict: [String: JSON] { if case .obj(let d) = self { return d } else { return [:] } }
    var strings: [String] { array.compactMap(\.string) }

    /// Back to Foundation types, for sending a value the server gave us straight back.
    var any: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .num(let n): return n
        case .str(let s): return s
        case .arr(let a): return a.map(\.any)
        case .obj(let d): return d.mapValues(\.any)
        }
    }
}

struct APIError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// The Habla "server", now on the device: speech recognition, the voice, scheduling and progress
/// run locally (`Backend`); grading and conversations go to the cloud service from there.
/// Paths and payloads are the ones the Python server used, so the views did not change.
enum API {
    static var defaultServer: String { CloudSecrets.baseURL }

    /// The cloud service address (grading and conversations).
    static var server: String {
        get { CloudClient.baseURL }
        set { CloudClient.baseURL = newValue }
    }

    // MARK: the test lesson's backend

    private final class PreviewBox: @unchecked Sendable {
        let lock = NSLock()
        var api: LocalAPI?
    }
    private static let preview = PreviewBox()
    private static let previewDirectory = FileManager.default.temporaryDirectory.appendingPathComponent("habla-test-lesson", isDirectory: true)

    /// The backend calls go to: the learner's own, or the test lesson's scratch copy while one is open.
    private static var backend: LocalAPI {
        preview.lock.lock()
        defer { preview.lock.unlock() }
        return preview.api ?? Backend.shared
    }

    /// From here until `endPreview`, every call reads and writes a copy of the learner's progress
    /// made now, so a test lesson records nothing.
    static func beginPreview() {
        let copy = Backend.shared.scratchCopy(in: previewDirectory)
        preview.lock.lock()
        preview.api = copy
        preview.lock.unlock()
    }

    static func endPreview() {
        preview.lock.lock()
        preview.api = nil
        preview.lock.unlock()
        try? FileManager.default.removeItem(at: previewDirectory)
    }

    static func get(_ path: String, _ query: [String: String] = [:], timeout: TimeInterval = 30) async throws -> JSON {
        try Task.checkCancellation()
        let out = try await backend.get(path, query)
        try Task.checkCancellation()
        return JSON(out)
    }

    static func post(_ path: String, _ body: [String: Any?], timeout: TimeInterval = 90) async throws -> JSON {
        try Task.checkCancellation()
        let out = try await backend.post(path, body.mapValues { $0 ?? NSNull() })
        try Task.checkCancellation()
        return JSON(out)
    }

    /// The spoken line, pre-rendered and bundled with the app. Throws for a line that was never
    /// rendered; the speaker then falls back to the system voice. `voice` picks a second speaker
    /// (e.g. "Puck"); a line not rendered in it falls back to the default voice, then the legacy one.
    static func voice(_ text: String, voice: String? = nil) async throws -> Data {
        guard let data = backend.voices.voice(text, voice: voice ?? VoiceBank.defaultVoice) else {
            throw APIError(message: "No recorded voice for this line.")
        }
        return data
    }
}

/// Lowercase, unaccented, letters and digits only: how two utterances are compared.
func plain(_ text: String) -> String {
    let folded = text.lowercased().folding(options: .diacriticInsensitive, locale: Locale(identifier: "es"))
    return folded.split(whereSeparator: { !($0.isASCII && ($0.isLetter || $0.isNumber)) }).joined(separator: " ")
}
