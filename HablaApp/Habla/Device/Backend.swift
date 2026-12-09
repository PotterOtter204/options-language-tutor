import Foundation
import SwiftUI

/// The on-device Habla "server": scheduling and storage (LocalAPI), speech (ASRHub), and the
/// cloud client for grading and conversations.
enum Backend {
    static let dataDirectory: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("Habla", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    static let shared: LocalAPI = {
        let resources = Bundle.main.resourceURL!
        let api = LocalAPI(
            hub: ASRHub.shared, cloud: CloudClient.shared, dataDirectory: dataDirectory,
            contentDirectory: resources, voiceDirectory: resources)
        // Session replay: each practice session is logged here, on the device (see SessionLog.swift)
        api.sessionLog = SessionLog(directory: sessionsDirectory)
        return api
    }()

    /// Where the session replay logs are kept (one folder per session, with its recordings).
    static var sessionsDirectory: URL { dataDirectory.appendingPathComponent("sessions", isDirectory: true) }

    private static var started = false

    /// Bring the recogniser the learner chose up in the background.
    static func start() async {
        guard !started else { return }
        started = true
        let status = (try? await shared.get("/api/status", [:])) as? [String: Any]
        let saved = (status?["settings"] as? [String: Any])?["asr_engine"] as? String
        ASRHub.shared.restoreChoice(saved)
        ASRHub.shared.preload()
    }
}

/// Shown while the speech model downloads or loads, and if it failed.
struct ModelBanner: View {
    @State private var activity = ModelActivity.shared

    var body: some View {
        if activity.phase == "downloading" || activity.phase == "loading" || activity.phase == "error" {
            HStack(spacing: 10) {
                if activity.phase == "error" {
                    Text("Speech model failed: \(activity.error ?? "")").lineLimit(2)
                    Spacer(minLength: 0)
                    Button("Retry") { ASRHub.shared.preload() }.buttonStyle(.plain).underline()
                } else {
                    ProgressView(value: activity.phase == "downloading" ? activity.progress : nil)
                        .progressViewStyle(.linear).frame(width: 90).tint(Papel.verm)
                    Text(activity.phase == "downloading"
                         ? "Downloading \(activity.label) · \(Int(activity.progress * 100))%"
                         : "Loading \(activity.label)…")
                    Spacer(minLength: 0)
                }
            }
            .font(.mono(11, weight: .regular))
            .foregroundStyle(Papel.ink)
            .padding(.horizontal, 14).padding(.vertical, 9)
            .background(Papel.paper.opacity(0.96))
            .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
            .transition(.move(edge: .top).combined(with: .opacity))
        }
    }
}
