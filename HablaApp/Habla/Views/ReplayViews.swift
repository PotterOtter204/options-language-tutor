#if os(macOS)
import AVFoundation
import AppKit
import SwiftUI

// Session replay (Mac only): step back through a practice session recorded by `SessionLog`: what
// was shown, the learner's recording, how it was graded (with the judge's exact prompt and reply),
// why the planner chose it, and what the answer did to the schedule.

// MARK: - reading the log

struct ReplayEntry: Identifiable {
    let id: Int
    let j: JSON
    /// The batch-level planner facts of the feed this entry was served in.
    let feed: JSON

    var kind: String { j["kind"].string ?? "" }
    var activity: JSON { j["activity"] }
    /// The item asked: a beat of the entry (a follow-up question, a turn), else the entry's own.
    var item: JSON { j["item"].exists ? j["item"] : activity["item"] }
    var type: String { activity["type"].string ?? kind }
    var verdict: String {
        if kind == "intro" { return j["answer"].exists ? ((j["passed"].bool ?? false) ? "green" : "red") : "" }
        if kind == "roleplay_turn" { return j["step"]["status"].string == "ROUTED" ? "green" : "red" }
        if j["answer"]["skipped"].bool ?? false { return "skipped" }
        return j["grade"]["verdict"].string ?? ""
    }
    var title: String {
        let shown = j["shown"]
        return shown["expected"].string ?? shown["phrase"].string ?? shown["prompt"].string ?? item["id"].string ?? type
    }
    var debug: JSON { activity["debug"] }
}

struct ReplaySession: Identifiable {
    let id: String
    let folder: URL
    let header: JSON
    let entries: [ReplayEntry]

    var started: Date { Date(timeIntervalSince1970: header["ts"].double ?? 0) }

    static func load(_ folder: URL) -> ReplaySession? {
        guard let text = try? String(contentsOf: folder.appendingPathComponent(SessionLog.fileName), encoding: .utf8) else { return nil }
        var header: JSON = .null
        var feed: JSON = .null
        var entries: [ReplayEntry] = []
        for line in text.split(separator: "\n") {
            guard let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) else { continue }
            let j = JSON(obj)
            switch j["event"].string {
            case "session": header = j
            case "feed": feed = j
            case "answer": entries.append(ReplayEntry(id: j["seq"].int ?? entries.count, j: j, feed: feed))
            default: break
            }
        }
        return ReplaySession(id: folder.lastPathComponent, folder: folder, header: header, entries: entries)
    }

    /// The sessions under `root`, newest first. `root` may itself be one session's folder.
    static func all(in root: URL) -> [ReplaySession] {
        if FileManager.default.fileExists(atPath: root.appendingPathComponent(SessionLog.fileName).path) {
            return load(root).map { [$0] } ?? []
        }
        return SessionLog.folders(in: root).reversed().compactMap(load)
    }
}

/// Plays the learner's recording for an answer.
@MainActor
@Observable
final class ReplayPlayer: NSObject, AVAudioPlayerDelegate {
    var playing: URL?
    @ObservationIgnored private var player: AVAudioPlayer?

    func toggle(_ url: URL) {
        if playing == url {
            stop()
            return
        }
        stop()
        guard let p = try? AVAudioPlayer(contentsOf: url) else { return }
        p.delegate = self
        player = p
        playing = url
        p.play()
    }

    func stop() {
        player?.stop()
        player = nil
        playing = nil
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in self.playing = nil }
    }
}

// MARK: - formatting

private func show(_ v: JSON) -> String {
    switch v {
    case .null: return "—"
    case .bool(let b): return b ? "yes" : "no"
    case .num(let n):
        if n == n.rounded(), abs(n) < 1e9 { return String(Int(n)) }
        return String(format: "%.3f", n).replacingOccurrences(of: #"0+$"#, with: "", options: .regularExpression)
    case .str(let s): return s.isEmpty ? "—" : s
    case .arr(let a): return a.isEmpty ? "—" : a.map(show).joined(separator: ", ")
    case .obj: return pretty(v)
    }
}

private func pretty(_ v: JSON) -> String {
    if case .str(let s) = v { return s }
    let any = v.any
    guard JSONSerialization.isValidJSONObject(any),
          let data = try? JSONSerialization.data(withJSONObject: any, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    else { return show(v) }
    return String(decoding: data, as: UTF8.self)
}

private let clockTime: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = "HH:mm:ss"
    return f
}()

private let dayTime: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = "d MMM · HH:mm"
    return f
}()

private func verdictColor(_ v: String) -> Color {
    switch v {
    case "green": return Papel.teal
    case "yellow": return Color(red: 0.75, green: 0.52, blue: 0.10)
    case "red": return Papel.verm
    default: return Papel.mute
    }
}

private func verdictWord(_ v: String) -> String {
    ["green": "Right", "yellow": "Almost", "red": "Missed", "skipped": "Skipped"][v] ?? "—"
}

// MARK: - small pieces

private struct Section<Content: View>: View {
    let title: String
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            MonoLabel(title, color: Papel.verm)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 16)
        .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
    }
}

/// Label and value pairs, set as a two-column table.
private struct Facts: View {
    let rows: [(String, String)]
    init(_ rows: [(String, String)]) { self.rows = rows.filter { !$0.1.isEmpty && $0.1 != "—" } }

    var body: some View {
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 5) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                GridRow {
                    MonoLabel(row.0, color: Papel.mute, size: 9).gridColumnAlignment(.leading)
                    Text(row.1).font(.serif(15)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

/// Exact text (a prompt, a reply, raw JSON): monospaced and selectable.
private struct CodeBlock: View {
    let text: String
    var body: some View {
        Text(text)
            .font(.mono(11.5, weight: .regular))
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(Papel.paperDeep.opacity(0.6))
            .overlay(Rectangle().stroke(Papel.hairline, lineWidth: 1))
    }
}

private struct Fold<Content: View>: View {
    let title: String
    @State private var open = false
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { open.toggle() } label: {
                MonoLabel((open ? "▾ " : "▸ ") + title, color: Papel.mute, size: 9.5).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open { content }
        }
    }
}

/// What the planner knew about each phrase: one row a phrase and skill.
private struct ChunkTable: View {
    let chunks: [JSON]
    /// The same phrases afterwards: changed cells are shown as before → after.
    var after: [JSON] = []

    private func cell(_ before: JSON, _ after: JSON?) -> String {
        let b = show(before)
        guard let after, after.exists, show(after) != b else { return b }
        return "\(b) → \(show(after))"
    }

    var body: some View {
        let later = Dictionary(after.compactMap { c in c["id"].string.map { ($0, c) } }, uniquingKeysWith: { a, _ in a })
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 4) {
            GridRow {
                ForEach(["Phrase", "Skill", "Tier", "Successes", "Streak", "Rung", "Fresh", "Due", "Recall", "Cost"], id: \.self) {
                    MonoLabel($0, color: Papel.mute, size: 8.5)
                }
            }
            ForEach(Array(chunks.enumerated()), id: \.offset) { _, c in
                ForEach(["p", "c"], id: \.self) { trace in
                    if c[trace].exists {
                        let t = c[trace]
                        let a = later[c["id"].string ?? ""]
                        let at = a?[trace]
                        let changed = at.map { $0.exists && (show($0["tier"]) != show(t["tier"]) || show($0["successes"]) != show(t["successes"]) || show($0["streak"]) != show(t["streak"])) } ?? false
                        GridRow {
                            Text(trace == "p" || !c["p"].exists ? (c["text"].string ?? c["id"].string ?? "") : "")
                                .font(.serif(14)).lineLimit(1).frame(maxWidth: 220, alignment: .leading)
                                .help((c["id"].string ?? "") + " · " + (c["english"].string ?? ""))
                            Text(trace == "p" ? "say" : "hear")
                            Text(cell(t["tier"], at?["tier"]))
                            Text(cell(t["successes"], at?["successes"]))
                            Text(cell(t["streak"], at?["streak"]))
                            Text(trace == "p" ? cell(c["rung"], a?["rung"]) : "")
                            Text(cell(t["fresh"], at?["fresh"]))
                            Text(cell(t["due"], at?["due"]))
                            Text(t["reps"].exists ? cell(t["retrievability"], at?["retrievability"]) : "—")
                            Text(cell(t["cost"], at?["cost"]))
                        }
                        .font(.mono(11, weight: changed ? .semibold : .regular))
                        .foregroundStyle(changed ? Papel.ink : Papel.ink.opacity(0.75))
                    }
                }
            }
        }
        .textSelection(.enabled)
    }
}

// MARK: - the page

struct ReplayPage: View {
    @Environment(Engine.self) private var engine
    @State private var root = Backend.sessionsDirectory
    @State private var sessions: [ReplaySession] = []
    @State private var sessionID: String?
    @State private var entryID: Int?
    @State private var player = ReplayPlayer()

    private var session: ReplaySession? { sessions.first { $0.id == sessionID } }
    private var entry: ReplayEntry? { session?.entries.first { $0.id == entryID } }

    private func reload() {
        sessions = ReplaySession.all(in: root)
        if session == nil { sessionID = sessions.first?.id }
        if entry == nil { entryID = session?.entries.first?.id }
    }

    private func step(_ by: Int) {
        guard let s = session, let i = s.entries.firstIndex(where: { $0.id == entryID }) else { return }
        let next = i + by
        guard s.entries.indices.contains(next) else { return }
        player.stop()
        entryID = s.entries[next].id
    }

    private func openFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.message = "Choose a folder of Habla sessions (exported from the phone), or one session’s folder."
        guard panel.runModal() == .OK, let url = panel.url else { return }
        root = url
        sessionID = nil
        entryID = nil
        reload()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 22) {
                MonoLabel("Session replay")
                MonoLabel(root == Backend.sessionsDirectory ? "This Mac" : root.lastPathComponent, color: Papel.mute, size: 9.5)
                Spacer()
                TextLink("Open…") { openFolder() }
                if root != Backend.sessionsDirectory {
                    TextLink("This Mac") {
                        root = Backend.sessionsDirectory
                        sessionID = nil
                        entryID = nil
                        reload()
                    }
                }
                TextLink("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([session?.folder ?? root]) }
                TextLink("Reload") { reload() }
                TextLink("Done", color: Papel.verm) {
                    player.stop()
                    engine.replayOpen = false
                }
            }
            .padding(.top, 6)
            .overlay(alignment: .bottom) { Rule() }

            HStack(alignment: .top, spacing: 0) {
                sessionList.frame(width: 230)
                Rectangle().fill(Papel.hairline).frame(width: 1)
                entryList.frame(width: 300)
                Rectangle().fill(Papel.hairline).frame(width: 1)
                detail.frame(maxWidth: .infinity)
            }
        }
        .padding(.horizontal, 24)
        .onAppear {
            #if DEBUG
            // Screenshot hooks: HABLA_REPLAY_DIR=/folder/of/sessions opens that folder instead of this
            // Mac's own; HABLA_REPLAY_ENTRY=N selects the Nth answer (from 1) of the newest session
            let env = ProcessInfo.processInfo.environment
            if let dir = env["HABLA_REPLAY_DIR"] { root = URL(fileURLWithPath: dir) }
            reload()
            if let n = env["HABLA_REPLAY_ENTRY"].flatMap({ Int($0) }), let s = session, s.entries.indices.contains(n - 1) {
                entryID = s.entries[n - 1].id
            }
            #else
            reload()
            #endif
        }
    }

    private var sessionList: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if sessions.isEmpty {
                    Text("No sessions recorded yet. Practise a little and they appear here.")
                        .font(.serif(15, italic: true)).foregroundStyle(Papel.mute).padding(.vertical, 16)
                }
                ForEach(sessions) { s in
                    let on = s.id == sessionID
                    Button {
                        player.stop()
                        sessionID = s.id
                        entryID = s.entries.first?.id
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(dayTime.string(from: s.started)).font(.serif(17)).foregroundStyle(on ? Papel.ink : Papel.ink.opacity(0.7))
                            HStack(spacing: 8) {
                                MonoLabel(Cast.sceneName(s.header["scene"].string ?? "", fallback: s.header["scene"].string ?? ""), color: Papel.mute, size: 9)
                                if s.header["kind"].string == "test" { MonoLabel("Test lesson", color: Papel.teal, size: 9) }
                                if let l = s.header["lesson"].string { MonoLabel(l, color: Papel.mute, size: 9) }
                            }
                            MonoLabel("\(s.entries.count) answers · \(s.header["device"].string ?? "")", color: Papel.faint, size: 9)
                        }
                        .padding(.vertical, 10)
                        .padding(.leading, 10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .overlay(alignment: .leading) { if on { Rectangle().fill(Papel.verm).frame(width: 2) } }
                        .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.trailing, 12)
        }
        .scrollIndicators(.hidden)
    }

    private var entryList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(session?.entries ?? []) { e in
                        let on = e.id == entryID
                        Button {
                            player.stop()
                            entryID = e.id
                        } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text("\(e.j["n"].int ?? 0)").font(.mono(10)).foregroundStyle(Papel.mute).frame(width: 22, alignment: .trailing)
                                Circle().fill(verdictColor(e.verdict)).frame(width: 7, height: 7)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(e.title).font(.serif(15)).lineLimit(1).foregroundStyle(on ? Papel.ink : Papel.ink.opacity(0.72))
                                    MonoLabel(e.j["label"].string ?? e.type, color: Papel.mute, size: 8.5)
                                }
                                Spacer(minLength: 0)
                            }
                            .padding(.vertical, 8)
                            .padding(.leading, 10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(on ? Papel.paperDeep.opacity(0.7) : .clear)
                            .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .id(e.id)
                    }
                }
            }
            .scrollIndicators(.hidden)
            .onChange(of: entryID) { _, id in
                if let id { withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo(id) } }
            }
        }
    }

    @ViewBuilder private var detail: some View {
        if let s = session, let e = entry {
            let index = s.entries.firstIndex { $0.id == e.id } ?? 0
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 18) {
                    Button { step(-1) } label: { MonoLabel("← Previous", color: index > 0 ? Papel.ink : Papel.faint) }
                        .keyboardShortcut(.leftArrow, modifiers: [])
                        .disabled(index == 0)
                    Button { step(1) } label: { MonoLabel("Next →", color: index < s.entries.count - 1 ? Papel.ink : Papel.faint) }
                        .keyboardShortcut(.rightArrow, modifiers: [])
                        .disabled(index >= s.entries.count - 1)
                    // Up and down step as well
                    Button("") { step(-1) }.keyboardShortcut(.upArrow, modifiers: []).opacity(0).frame(width: 0, height: 0)
                    Button("") { step(1) }.keyboardShortcut(.downArrow, modifiers: []).opacity(0).frame(width: 0, height: 0)
                    Spacer()
                    MonoLabel("\(index + 1) of \(s.entries.count)", color: Papel.mute, size: 9.5)
                }
                .buttonStyle(.plain)
                .padding(.vertical, 10)
                .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }

                ScrollViewReader { proxy in
                    ScrollView {
                        ReplayDetail(session: s, entry: e, player: player).padding(.bottom, 40)
                    }
                    .scrollIndicators(.hidden)
                    #if DEBUG
                    // Screenshot hook: HABLA_REPLAY_SECTION=answer|why|judge|effect opens at that section
                    .onAppear {
                        if let section = ProcessInfo.processInfo.environment["HABLA_REPLAY_SECTION"] {
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { proxy.scrollTo(section, anchor: .top) }
                        }
                    }
                    #endif
                }
                .id(e.id)
            }
            .padding(.leading, 20)
        } else {
            Text("Choose a session.").font(.serif(17, italic: true)).foregroundStyle(Papel.mute).padding(24)
        }
    }
}

// MARK: - one entry

private struct ReplayDetail: View {
    let session: ReplaySession
    let entry: ReplayEntry
    let player: ReplayPlayer

    private var j: JSON { entry.j }
    private var shown: JSON { j["shown"] }
    private var answer: JSON { j["answer"] }
    private var grade: JSON { j["grade"] }
    private var replay: JSON { grade["replay"] }
    private var judge: JSON { replay["judge"] }
    private var debug: JSON { entry.debug }
    private var feed: JSON { entry.feed["debug"] }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            heading
            shownSection
            if answer.exists { answerSection.id("answer") }
            if grade.exists || entry.kind == "intro" || entry.kind == "roleplay_turn" { verdictSection }
            whySection.id("why")
            if grade.exists { judgeSection.id("judge") }
            if grade.exists || j["penalty"].exists { effectSection.id("effect") }
            Section(title: "Raw record") {
                Fold(title: "Everything stored for this answer") { CodeBlock(text: pretty(j)) }
                if entry.feed.exists { Fold(title: "The batch it was served in") { CodeBlock(text: pretty(entry.feed)) } }
            }
        }
    }

    // What it was

    private var heading: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                MonoLabel("No. \(j["n"].int ?? 0)", color: Papel.verm)
                MonoLabel(j["label"].string ?? entry.type, color: Papel.mute)
                MonoLabel(entry.type, color: Papel.mute)
                if let r = entry.activity["reason"].string ?? debug["target"]["reason"].string { MonoLabel(r, color: Papel.teal) }
                if entry.activity["aid"].string == "repair" { MonoLabel("Straight back after a miss", color: Papel.verm) }
                if (j["tries"].int ?? 0) > 0 { MonoLabel("Came back · try \((j["tries"].int ?? 0) + 1)", color: Papel.verm) }
                Spacer()
                MonoLabel(clockTime.string(from: Date(timeIntervalSince1970: j["ts"].double ?? 0)), color: Papel.mute, size: 9.5)
            }
            Text(entry.title).font(.serif(30, display: true)).tracking(-0.5).textSelection(.enabled)
            if !verdictWord(entry.verdict).isEmpty, entry.verdict != "" {
                MonoLabel(verdictWord(entry.verdict), color: verdictColor(entry.verdict), size: 12)
            }
        }
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
    }

    private var shownSection: some View {
        Section(title: "What was shown") {
            Facts([
                ("Phrase", show(shown["phrase"])), ("Meaning", show(shown["english"])), ("Note", show(shown["note"])),
                ("Instruction", show(shown["instruction"])), ("Prompt", show(shown["prompt"])),
                ("Character said", show(shown["cue_es"])), ("Which means", show(shown["cue_en"])),
                ("Expected answer", show(shown["expected"])), ("Hint offered", show(shown["hint"])),
                ("Listening", show(shown["conditions"])), ("Speech rate", shown["cue_es"].exists ? show(shown["listening_rate"]) : ""),
                ("Graded as", show(shown["task"])), ("Item", show(entry.item["id"])), ("Variant", show(entry.item["active_variant_id"])),
                ("Lesson", show(entry.activity["lesson_id"])),
                ("Load / budget", entry.activity["load"].exists ? "\(show(entry.activity["load"])) / \(show(entry.activity["budget"]))" : ""),
                ("Listening load / budget", entry.activity["load_c"].exists ? "\(show(entry.activity["load_c"])) / \(show(entry.activity["budget_c"]))" : ""),
            ])
            if entry.item["state_card"].exists {
                Fold(title: "The plan card") { CodeBlock(text: pretty(entry.item["state_card"])) }
            }
            Fold(title: "The entry as the planner served it") { CodeBlock(text: pretty(entry.activity)) }
        }
    }

    // What the learner said

    private var answerSection: some View {
        let asr = answer["asr"]
        let audio = answer["audio"].string.map { session.folder.appendingPathComponent($0) }
        let has = audio.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
        return Section(title: "The answer") {
            HStack(spacing: 14) {
                if let audio, has {
                    Button { player.toggle(audio) } label: {
                        MonoLabel(player.playing == audio ? "■ Stop" : "▶ Play recording", color: Papel.verm, size: 11.5)
                            .padding(.horizontal, 10).padding(.vertical, 7)
                            .overlay(Rectangle().stroke(Papel.verm, lineWidth: 1))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(.space, modifiers: [])
                    if let s = asr["audio_s"].double { MonoLabel(String(format: "%.1f s", s), color: Papel.mute, size: 9.5) }
                } else {
                    MonoLabel(answer["clip_id"].string == nil ? "No recording (answered without the microphone)" : "Recording not found", color: Papel.mute, size: 9.5)
                }
            }
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 6) {
                GridRow {
                    MonoLabel("Heard", color: Papel.mute, size: 9)
                    Text(show(answer["transcript"])).font(.serif(20)).textSelection(.enabled)
                }
                GridRow {
                    MonoLabel("Expected", color: Papel.mute, size: 9)
                    Text(show(shown["expected"])).font(.serif(20)).foregroundStyle(Papel.ink.opacity(0.6)).textSelection(.enabled)
                }
            }
            Facts([
                ("Skipped", (answer["skipped"].bool ?? false) ? "yes" : ""), ("Recognition failed", (answer["error"].bool ?? false) ? "yes" : ""),
                ("Started speaking after", answer["onset_ms"].exists ? "\(show(answer["onset_ms"])) ms" : ""),
                ("Hints used", ["0": "none", "1": "a nudge (counts half)", "2": "the answer (does not count)"][show(answer["hinted"])] ?? show(answer["hinted"])),
                ("Asked to hear it again", show(answer["used_replay"])),
                ("Unsteered transcript", show(asr["free_text"])), ("Steered to an expected answer", show(asr["steered"])),
                ("Matched", show(asr["matched_kind"])), ("Gap", show(asr["gap"])), ("Margin", show(asr["margin"])),
                ("Closest expected", show(asr["best_expected"])), ("Its gap", show(asr["best_expected_gap"])),
                ("Decoy blocked", show(asr["decoy_blocked"])), ("Language penalty", show(asr["lang_penalty"])),
                ("Foreign words", show(asr["foreign_words"])), ("Recogniser", show(asr["model"].exists ? asr["model"] : asr["engine"])),
                ("Recognition took", asr["ms"].exists ? "\(show(asr["ms"])) ms" : ""), ("Clip", show(answer["clip_id"])),
            ])
            if asr.exists { Fold(title: "Everything the recogniser returned") { CodeBlock(text: pretty(asr)) } }
        }
    }

    // How it was graded

    private var verdictSection: some View {
        Section(title: "Verdict") {
            if entry.kind == "intro" {
                Facts([
                    ("Said the phrase", answer.exists ? show(j["passed"]) : "not asked (a phrase to recognise only)"),
                    ("Marked as introduced", show(j["marked_introduced"])),
                ])
            } else if entry.kind == "roleplay_turn" {
                let step = j["step"]
                Facts([
                    ("Status", show(step["status"])), ("Picked", show(step["debug"]["picked"])), ("Finished", show(step["finished"])),
                    ("Phrases credited", show(step["learner_chunks"])), ("Queued for practice", show(step["micro_drills_added"])),
                    ("Character answered", show(step["npc"]["text_es"])),
                ])
                Fold(title: "The step as it came back") { CodeBlock(text: pretty(step)) }
            } else {
                Facts([
                    ("Verdict", "\(verdictWord(grade["verdict"].string ?? "")) (\(show(grade["verdict"])))"), ("Reason", show(grade["reason"])),
                    ("Partial", show(grade["partial"])), ("Word for word", show(grade["exact"])),
                    ("Same meaning", show(grade["same_meaning"])), ("Right language", show(grade["right_lang"])), ("Grammar", show(grade["grammar"])),
                    ("Target", show(grade["target"])), ("Phrases matched", show(grade["expected_chunks"])),
                    ("Other phrases matched", show(grade["alternate_chunks"])), ("Meanings failed", show(grade["failed"])),
                    ("Understood the line", grade["coupled"].exists ? show(grade["comp_verdict"]) : ""),
                    ("Said it right", grade["coupled"].exists ? show(grade["prod_verdict"]) : ""),
                    ("Addressed the line", grade["addressed_stimulus"].exists ? "\(show(grade["addressed_stimulus"]["pass"])) · chose \(show(grade["addressed_stimulus"]["choice"])) · expected \(show(grade["addressed_stimulus"]["expected"]))" : ""),
                    ("Judge took", (grade["ms"].double ?? 0) > 0 ? "\(show(grade["ms"])) ms" : ""), ("From the judge's cache", show(grade["cached"])),
                    ("Graded on the device", show(grade["local"])), ("Counted for the schedule", show(replay["committed"])),
                ])
                let meaning = grade["meaning"].dict
                if !meaning.isEmpty {
                    Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 4) {
                        GridRow {
                            MonoLabel("Meaning", color: Papel.mute, size: 8.5)
                            MonoLabel("p", color: Papel.mute, size: 8.5)
                            MonoLabel("Pass", color: Papel.mute, size: 8.5)
                            MonoLabel("What it checks", color: Papel.mute, size: 8.5)
                        }
                        ForEach(meaning.keys.sorted(), id: \.self) { code in
                            GridRow {
                                Text(code).font(.mono(11, weight: .regular))
                                Text(show(meaning[code]?["p"] ?? .null)).font(.mono(11, weight: .regular))
                                Text(show(meaning[code]?["pass"] ?? .null)).font(.mono(11, weight: .regular))
                                Text(show(meaning[code]?["description"] ?? .null)).font(.serif(14)).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .textSelection(.enabled)
                }
            }
        }
    }

    // Why the planner chose it

    private var whySection: some View {
        Section(title: "Why this was chosen") {
            if debug.exists {
                if let how = debug["how"].string {
                    Text(how).font(.serif(16, italic: true)).foregroundStyle(Papel.ink.opacity(0.8)).fixedSize(horizontal: false, vertical: true)
                }
                let t = debug["target"]
                Facts([
                    ("Step", show(debug["step"])),
                    ("Chosen for", t.exists ? "\(show(t["chunk"])) · \(t["trace"].string == "p" ? "saying" : "hearing")" : ""),
                    ("Target's reason", show(t["reason"])),
                    ("Target's place in line", t["position"].exists ? "\((t["position"].int ?? 0) + 1) of \(show(t["of"]))" : ""),
                    ("Owed a drill on its own", t["solo"].exists ? show(t["solo"]) : ""),
                    ("Pass", debug["pass"].exists ? ["0": "0 · the normal one", "1": "1 · relaxed (listening past its share, reviews past their limit)", "2": "2 · last resort (a phrase alone)"][show(debug["pass"])] ?? show(debug["pass"]) : ""),
                    ("Picked", show(debug["picked"])),
                    ("TAP item's value", show(debug["tap_value"])), ("Plain line's value", show(debug["recipe_value"])),
                    ("TAP candidate", debug["tap_candidate"].exists ? "\(show(debug["tap_candidate"]["item"])) · \(show(debug["tap_candidate"]["type"])) · load \(show(debug["tap_candidate"]["load"]))" : ""),
                    ("Plain-line candidate", debug["recipe_candidate"].exists ? "\(show(debug["recipe_candidate"]["text"])) · \(show(debug["recipe_candidate"]["type"])) · load \(show(debug["recipe_candidate"]["load"]))" : ""),
                    ("Also covers", show(debug["also_covers_pending"])),
                    ("Fill score", show(debug["score"])),
                    ("Score made of", debug["score_parts"].exists ? debug["score_parts"].dict.sorted { $0.key < $1.key }.map { "\($0.key) \(show($0.value))" }.joined(separator: " · ") : ""),
                    ("Candidates weighed", show(debug["candidates"])),
                    ("Runner-up", debug["runner_up"].exists ? "\(show(debug["runner_up"]["item"])) · \(show(debug["runner_up"]["type"])) · score \(show(debug["runner_up"]["score"]))" : ""),
                    ("Exchange value", debug["step"].string == "exchange" ? "\(show(debug["value"])) (needs \(show(debug["needs_at_least"])))" : ""),
                    ("Other ready exchanges", debug["ready_exchanges"].exists ? debug["ready_exchanges"].array.map { "\(show($0["id"])) \(show($0["value"]))" }.joined(separator: " · ") : ""),
                    ("Line", show(debug["line"])), ("Source", show(debug["source"])),
                    ("Task and its factor", debug["task"].exists ? "\(show(debug["task"])) × \(show(debug["task_factor"]))" : ""),
                    ("Load / budget", debug["load"].exists ? "\(show(debug["load"])) / \(show(debug["budget"])) = \(show(debug["load_over_budget"]))" : ""),
                    ("Listening load / budget", debug["load_c"].exists ? "\(show(debug["load_c"])) / \(show(debug["budget_c"]))" : ""),
                    ("Allowance over the budget", debug["allowance"].exists ? "× \(show(debug["allowance"]))" : ""),
                    ("Rung of the line", show(debug["rung_of_line"])), ("Outside the lesson", show(debug["outside_lesson"])),
                    ("Done a moment ago", show(debug["just_done"])),
                    ("First drills needed", show(debug["solo_drills_needed"])), ("Place in the intro queue", debug["queue_position"].exists ? "\((debug["queue_position"].int ?? 0) + 1)" : ""),
                    ("Introduced with", show(debug["partner"])),
                    ("Lesson phrases known / settled", debug["lesson_phrases"].exists ? "\(show(debug["known"])) / \(show(debug["settled"])) of \(show(debug["lesson_phrases"]))" : ""),
                    ("Not yet settled", show(debug["not_settled"])),
                ])
                if !debug["chunks"].array.isEmpty {
                    MonoLabel("Each phrase, as the planner saw it", color: Papel.mute, size: 9).padding(.top, 4)
                    ChunkTable(chunks: debug["chunks"].array)
                }
                if !debug["heard_chunks"].array.isEmpty {
                    MonoLabel("What the character says", color: Papel.mute, size: 9).padding(.top, 4)
                    ChunkTable(chunks: debug["heard_chunks"].array)
                }
            } else {
                Text(noDebugNote).font(.serif(15, italic: true)).foregroundStyle(Papel.mute).fixedSize(horizontal: false, vertical: true)
            }
            if feed.exists {
                MonoLabel("The batch", color: Papel.mute, size: 9).padding(.top, 6)
                let st = feed["settings"]
                Facts([
                    ("Lesson", feed["unit_done"].bool == true ? "unit done · review" : show(feed["lesson"])),
                    ("Batch", "\(show(feed["batch"])) (mod 3 = \(show(feed["batch_mod_3"])))"),
                    ("Speaking budget", show(feed["budget_p"])), ("Listening budget", show(feed["budget_c"])),
                    ("Allowance for combined entries", "× \(show(feed["combo_allowance"]))"),
                    ("First drills for a new phrase", "\(show(feed["solo_need"])) (recent accuracy \(feed["recent_accuracy"].double.map { "\(Int(($0 * 100).rounded()))%" } ?? "not enough answers yet") over the last \(show(feed["accuracy_window"])); two below \(Int((feed["two_solo_drills_below"].double ?? 0.9) * 100))%)"),
                    ("Settings", "pace \(show(st["pace"])) · challenge \(show(st["challenge"])) · first practice \(show(st["solo_practice"])) · new phrases first \(st["explainer_new"].string == "after" ? "off" : "on") · listening \(show(st["listening"]))"),
                    ("Active places", "\(show(feed["active_weight"])) of \(show(feed["cap"])) used · room for new \(show(feed["room_for_new"]))"),
                    ("New phrases left today", "\(show(feed["new_left_today"])) (\(show(feed["introduced_today"])) introduced today)"),
                    ("New in this batch", show(feed["new_this_batch"])),
                    ("Drill places", "\(show(feed["drill_places"]["asked"])) asked · \(show(feed["drill_places"]["after_new_phrase_drills"])) after new-phrase drills · \(show(feed["drill_places"]["after_exchanges"])) after exchanges · \(show(feed["drill_places"]["filled"])) filled"),
                    ("Listening share", "\(show(feed["listen_count"])) of \(show(feed["listen_quota"])) · \(show(feed["listening_unsettled"])) phrases to follow unsettled"),
                    ("Done a moment ago", show(feed["just_done"])),
                    ("Met in a conversation", show(feed["met_in_conversation"])), ("Conversation repairs waiting", show(feed["conversation_repairs"])),
                ])
                if !feed["intro_decisions"].array.isEmpty {
                    Fold(title: "New phrases waiting, and what happened to each (\(show(feed["intro_queue_length"])) in the queue)") {
                        Facts(feed["intro_decisions"].array.map { ("\(show($0["text"]))", show($0["outcome"])) })
                    }
                }
                if !feed["targets"].array.isEmpty {
                    Fold(title: "Every target of the batch, most pressing first (\(show(feed["targets_total"])))") {
                        Facts(feed["targets"].array.map {
                            ("\(show($0["text"])) · \($0["trace"].string == "p" ? "say" : "hear") · \(show($0["reason"]))", show($0["outcome"]))
                        })
                    }
                }
            }
        }
    }

    private var noDebugNote: String {
        if entry.activity["aid"].string == "repair" {
            return "Not planned by the feed: the phrase missed in the answer before came straight back on its own (see that answer’s effect on the schedule)."
        }
        if session.header["kind"].string == "test" {
            return "A test lesson: the entry was lifted straight from the content, with none of the feed’s planning."
        }
        if entry.kind == "roleplay_turn" { return "A turn of an open conversation: the character’s lines are chosen in the cloud, not by the feed’s planner." }
        return "The planner’s reasons were not recorded for this entry."
    }

    // The judge

    private var judgeSection: some View {
        let cloud = judge["cloud"]
        let path = judge["path"].string ?? ""
        let cloudPath = cloud["path"].string ?? ""
        let summary: String = {
            switch path {
            case "exact_on_device": return "Not sent to the judge. The transcript matched an authored answer word for word, so it was graded on this device."
            case "no_speech": return "Not sent to the judge. Nothing was heard."
            case "on_device_fallback": return "Not judged by the model. " + (judge["note"].string ?? "")
            case "cloud":
                switch cloudPath {
                case "judge": return "Sent to the judge (\(show(cloud["model"]))). Below: exactly what was sent, and its reply."
                case "cache": return "Sent to the cloud, which answered from its cache: an identical answer to this item had been judged before." + (cloud["request"].exists ? " Below: the earlier call that produced the cached verdict." : " The earlier call’s prompt was not kept.")
                case "exact": return "Sent to the cloud, which matched an authored answer word for word: the judge was not asked."
                case "no_speech": return "Sent to the cloud, which heard nothing to grade."
                default: return judge["note"].string ?? "Sent to the cloud for grading."
                }
            default: return "No record of how this was judged."
            }
        }()
        return Section(title: "The judge") {
            Text(summary).font(.serif(16)).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Facts([
                ("Judge asked", show(judge["called"])), ("Path", cloudPath.isEmpty ? path : "\(path) → \(cloudPath)"),
                ("Model", show(cloud["model"])), ("Endpoint", show(cloud["endpoint"])),
                ("Took", cloud["seconds"].exists ? "\(show(cloud["seconds"])) s · attempt \(show(cloud["attempts"]))" : ""),
                ("Thresholds", cloud["thresholds"].exists ? cloud["thresholds"].dict.sorted { $0.key < $1.key }.map { "\($0.key) \(show($0.value))" }.joined(separator: " · ") : ""),
            ])
            if cloud["request"].exists {
                MonoLabel("Prompt sent to the model (the request body, exactly)", color: Papel.mute, size: 9)
                CodeBlock(text: pretty(cloud["request"]))
            }
            if cloud["raw_reply"].exists {
                MonoLabel("The model’s raw reply", color: Papel.mute, size: 9)
                CodeBlock(text: show(cloud["raw_reply"]))
            }
            if judge["request_to_cloud"].exists {
                Fold(title: "What the app sent to its cloud grader") { CodeBlock(text: pretty(judge["request_to_cloud"])) }
            }
        }
    }

    // What it did

    private var effectSection: some View {
        let penalty = j["penalty"]
        let updates = grade["fsrs_updates"].array
        let before = replay["budget_before"], after = (penalty["replay"]["budget_after"].exists ? penalty["replay"] : replay)["budget_after"]
        func move(_ k: String) -> String {
            guard before[k].exists else { return "" }
            let a = show(before[k]), b = show(after[k])
            return a == b ? "\(a) (unchanged)" : "\(a) → \(b)"
        }
        return Section(title: "Effect on the schedule") {
            Facts([
                ("Speaking budget", move("p")), ("Listening budget", move("c")),
                ("Entry's load at the time", grade["pacing"].exists ? "\(show(grade["pacing"]["load"])) (speaking)" : ""),
                ("Listening load at the time", grade["pacing_c"].exists ? show(grade["pacing_c"]["load"]) : ""),
                ("Counted", grade.exists ? ((replay["committed"].bool ?? true) ? "yes" : "no: the answer was shown first") : ""),
            ])
            if !updates.isEmpty {
                MonoLabel("Memory updates (FSRS)", color: Papel.mute, size: 9).padding(.top, 4)
                Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 4) {
                    GridRow {
                        ForEach(["Card", "Skill", "State", "Stability (days)", "Strength"], id: \.self) { MonoLabel($0, color: Papel.mute, size: 8.5) }
                    }
                    ForEach(Array(updates.enumerated()), id: \.offset) { _, u in
                        GridRow {
                            Text(show(u["node_id"]))
                            Text(u["trace"].string == "p" ? "say" : "hear")
                            Text(show(u["state"]))
                            Text(String(format: "%.2f", u["stability"].double ?? 0))
                            Text(show(u["mastery"]))
                        }
                        .font(.mono(11, weight: .regular))
                    }
                }
                .textSelection(.enabled)
            } else if grade.exists {
                Text("No memory cards were updated by the grade itself.").font(.serif(15, italic: true)).foregroundStyle(Papel.mute)
            }
            if !replay["chunks_before"].array.isEmpty {
                MonoLabel("Each phrase, before → after the grade", color: Papel.mute, size: 9).padding(.top, 4)
                ChunkTable(chunks: replay["chunks_before"].array, after: replay["chunks_after"].array)
            }
            if penalty.exists {
                MonoLabel("The miss that followed", color: Papel.verm, size: 9).padding(.top, 8)
                Facts([
                    ("Cards marked again", show(penalty["updated"])), ("Skill penalised", show(j["penalty_request"]["trace"])),
                    ("Meanings penalised", show(j["penalty_request"]["codes"])),
                    ("Came straight back as", penalty["repair"]["type"].exists ? "\(show(penalty["repair"]["type"])) · \(show(penalty["repair"]["item"]["target_es"].exists ? penalty["repair"]["item"]["target_es"] : penalty["repair"]["item"]["text_es"]))" : "nothing (no repair drill)"),
                ])
                if !penalty["replay"]["chunks_before"].array.isEmpty {
                    ChunkTable(chunks: penalty["replay"]["chunks_before"].array, after: penalty["replay"]["chunks_after"].array)
                }
                Fold(title: "The penalty as sent and answered") {
                    CodeBlock(text: pretty(j["penalty_request"]))
                    CodeBlock(text: pretty(penalty))
                }
            } else if grade["verdict"].string == "red", grade.exists {
                let r = grade["reason"].string ?? ""
                Text(r == "no_speech" || r == "error" ? "Nothing was heard, so nothing was marked down." : "No penalty was sent (the answer had been shown, or this kind of question does not penalise).")
                    .font(.serif(15, italic: true)).foregroundStyle(Papel.mute)
            }
        }
    }
}
#endif
