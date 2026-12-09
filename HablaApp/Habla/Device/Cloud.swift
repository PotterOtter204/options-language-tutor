import Foundation

/// Client for the Habla cloud service (Cloud Run): grading and conversation routing.
///
/// A conversation travels as a signed token that changes on every turn. The rest of the app
/// keeps the id from `/v1/roleplay/start` for the whole conversation, so this client swaps in a
/// stable local id and keeps the latest token behind it.
final class CloudClient: CloudService, @unchecked Sendable {
    static let shared = CloudClient()

    private let lock = NSLock()
    private var tokens: [String: String] = [:]
    private let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.waitsForConnectivity = false
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.timeoutIntervalForRequest = 60
        return URLSession(configuration: c)
    }()

    /// The service address; the settings page can override it.
    static var baseURL: String {
        get {
            let saved = UserDefaults.standard.string(forKey: "cloudURL") ?? ""
            return saved.isEmpty ? CloudSecrets.baseURL : saved
        }
        set {
            let v = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
            UserDefaults.standard.set(v == CloudSecrets.baseURL ? "" : v, forKey: "cloudURL")
        }
    }

    func post(_ path: String, _ body: [String: Any]) async throws -> [String: Any] {
        var body = body
        var localID: String?
        if path == "/v1/roleplay/step", let id = body["session"] as? String {
            localID = id
            body["session"] = lock.withLock { tokens[id] } ?? id
        }
        guard let url = URL(string: Self.baseURL + path) else { throw APIError(message: "The cloud address is not valid.") }
        var r = URLRequest(url: url)
        r.httpMethod = "POST"
        r.timeoutInterval = 90
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.setValue("Bearer \(CloudSecrets.appKey)", forHTTPHeaderField: "Authorization")
        r.httpBody = try JSONSerialization.data(withJSONObject: body)

        let data: Data, response: URLResponse
        do {
            (data, response) = try await session.data(for: r)
        } catch let e as URLError where e.code == .cancelled {
            throw CancellationError()
        } catch let e as URLError where e.code == .timedOut {
            throw APIError(message: "The Habla service took too long to answer.")
        } catch is URLError {
            throw APIError(message: "Could not reach the Habla service. Check the internet connection.")
        }
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            if http.statusCode == 410 { throw LocalAPIError(410, json["error"] as? String ?? "This conversation expired. Start it again.") }
            throw APIError(message: json["error"] as? String ?? "The Habla service answered with an error (\(http.statusCode)).")
        }

        var out = json
        if let token = json["session"] as? String {
            let id = localID ?? UUID().uuidString.lowercased()
            lock.withLock {
                if tokens.count > 50 { tokens.removeAll() }
                tokens[id] = token
            }
            out["session"] = id
        }
        return out
    }
}
