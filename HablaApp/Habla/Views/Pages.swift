import SwiftUI

// MARK: - home: choose what to practise

struct HomePage: View {
    @Environment(Engine.self) private var engine
    /// The test lesson: whether its list is open, and the question types ticked (kept between launches).
    @AppStorage("test_lesson_open") private var testOpen = false
    @AppStorage("test_lesson_types") private var testPicked = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            PageHeader(left: "Habla", right: "Almanac") {} rightAction: { engine.show(.almanac) }
            MonoLabel("Choose a goal", color: Papel.verm).padding(.top, 30)
            Text("What do you want to be able to do?")
                .font(.serif(34, display: true)).tracking(-0.8).tightLeading()
                .padding(.top, 12).padding(.bottom, 24)
            Rule()
            ScrollViewReader { proxy in
                VStack(alignment: .leading, spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(engine.scenes) { scene in
                            if scene.lessons.isEmpty {
                                goalsScene(scene)
                            } else {
                                lessonScene(scene)
                            }
                        }
                        if !engine.testKinds.isEmpty { testLesson.id("test-lesson") }
                    }
                }
                .scrollIndicators(.hidden)
                // Back from a test lesson: its list is where the page opens, to pick the next types
                .onAppear {
                    if engine.backFromTest, testOpen { proxy.scrollTo("test-lesson", anchor: .top) }
                }
                HStack(spacing: 24) {
                    TextLink("Almanac") { engine.show(.almanac) }
                    TextLink("Settings") { engine.show(.settings) }
                    if !engine.testKinds.isEmpty {
                        // The test lesson sits under the scenes: this opens it and brings it into view
                        TextLink("Test lesson", color: Papel.teal) {
                            testOpen = true
                            Task {
                                try? await Task.sleep(for: .milliseconds(60))
                                withAnimation(.easeOut(duration: 0.3)) { proxy.scrollTo("test-lesson", anchor: .top) }
                            }
                        }
                    }
                }
                .padding(.bottom, 16)
                }
            }
        }
        .padding(.horizontal, 28)
    }

    /// The question types ticked, in the order the list shows them.
    private var picked: [String] {
        let chosen = Set(testPicked.split(separator: ",").map(String.init))
        return engine.testKinds.map(\.key).filter(chosen.contains)
    }

    private func toggle(_ key: String) {
        var chosen = Set(picked)
        if !chosen.insert(key).inserted { chosen.remove(key) }
        testPicked = engine.testKinds.map(\.key).filter(chosen.contains).joined(separator: ",")
    }

    /// A lesson made of whichever question types are ticked, one entry of each: for seeing how a type
    /// looks and behaves without working through a real lesson to reach it.
    private var testLesson: some View {
        let chosen = picked
        return VStack(alignment: .leading, spacing: 0) {
            Button { testOpen.toggle() } label: {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Circle()
                        .stroke(Papel.teal, lineWidth: 1.25)
                        .frame(width: 8, height: 8)
                        .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 7 }
                    Text("Test lesson").font(.serif(30, display: true)).tracking(-0.5)
                    MonoLabel("preview", color: Papel.mute, size: 9.5)
                    Spacer()
                    MonoLabel(testOpen ? "Close" : "Open", color: Papel.mute, size: 9.5)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Test lesson, \(testOpen ? "open" : "closed")")

            if testOpen {
                Text("Pick question types to see one of each. Nothing is recorded.")
                    .font(.serif(15, italic: true))
                    .foregroundStyle(Papel.mute)
                    .padding(.leading, 20)
                    .padding(.top, 8)
                ForEach(engine.testKinds) { kind in
                    let on = chosen.contains(kind.key)
                    Button { toggle(kind.key) } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(on ? "✓" : "·")
                                .font(.serif(15))
                                .foregroundStyle(on ? Papel.teal : Papel.faint)
                                .frame(width: 14, alignment: .leading)
                            Text(kind.label)
                                .font(.serif(16))
                                .foregroundStyle(on ? Papel.ink : Papel.ink.opacity(0.6))
                                .multilineTextAlignment(.leading)
                                .layoutPriority(1)
                            Spacer(minLength: 8)
                            MonoLabel(kind.note, color: Papel.mute, size: 8.5)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                        }
                        .padding(.leading, 20)
                        .padding(.top, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(kind.label), \(on ? "selected" : "not selected")")
                }
                HStack(spacing: 24) {
                    Button { engine.startTest(chosen) } label: {
                        MonoLabel(chosen.isEmpty ? "Pick a type" : "Preview \(chosen.count) →", color: chosen.isEmpty ? Papel.faint : Papel.verm)
                            .padding(.top, 14)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(chosen.isEmpty)
                    Button {
                        testPicked = chosen.count == engine.testKinds.count ? "" : engine.testKinds.map(\.key).joined(separator: ",")
                    } label: {
                        MonoLabel(chosen.count == engine.testKinds.count ? "Clear" : "Select all", color: Papel.mute)
                            .padding(.top, 14)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.leading, 20)
            }
        }
        .padding(.vertical, 20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
    }

    private func sceneHeader(_ scene: SceneInfo) -> some View {
        let started = scene.passed > 0
        return HStack(alignment: .firstTextBaseline, spacing: 12) {
            Circle()
                .fill(started ? Papel.verm : .clear)
                .overlay(Circle().stroke(started ? Papel.verm : Papel.ink, lineWidth: 1.25))
                .frame(width: 8, height: 8)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 7 }
            Text(scene.name).font(.serif(30, display: true)).tracking(-0.5)
            MonoLabel("with " + Cast.character(scene.key).name, color: Papel.mute, size: 9.5)
            Spacer()
            (Text("\(scene.passed)").font(.serif(20)) + Text("/\(scene.total)").font(.serif(13)).foregroundColor(Papel.mute))
        }
    }

    /// A scene without lessons: its goals, the whole block one button.
    private func goalsScene(_ scene: SceneInfo) -> some View {
        let started = scene.passed > 0
        return Button { engine.enter(scene.key) } label: {
            VStack(alignment: .leading, spacing: 0) {
                sceneHeader(scene)
                ForEach(Array(scene.goals.enumerated()), id: \.offset) { i, goal in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text("\(i + 1)").font(.serif(15, italic: true)).foregroundStyle(Papel.verm).frame(width: 14, alignment: .leading)
                        Text(goal).font(.serif(16)).foregroundStyle(Papel.ink.opacity(0.78)).multilineTextAlignment(.leading)
                    }
                    .padding(.leading, 20)
                    .padding(.top, 9)
                }
                MonoLabel(started ? "Continue →" : "Begin →", color: Papel.verm).padding(.leading, 20).padding(.top, 14)
            }
            .padding(.vertical, 20)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// A scene with lessons: the roadmap, each lesson that is open a way in.
    private func lessonScene(_ scene: SceneInfo) -> some View {
        let started = scene.passed > 0 || scene.lessons.contains { $0.isCompleted }
        let open = LessonInfo.openIDs(scene.lessons)
        let active = scene.activeLesson
        let cta: String = {
            guard let active else { return started ? "Continue →" : "Begin →" }
            if active.allDone { return "Review →" }
            return (started ? "Continue" : "Begin") + " · Lesson \(active.number) →"
        }()
        return VStack(alignment: .leading, spacing: 0) {
            Button { engine.enter(scene.key) } label: {
                sceneHeader(scene).contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            ForEach(scene.lessons) { l in
                let isOpen = open.contains(l.id)
                Button { engine.enter(scene.key, lesson: l.id) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text("\(l.number)")
                            .font(.serif(15, italic: true))
                            .foregroundStyle(isOpen ? Papel.verm : Papel.faint)
                            .frame(width: 14, alignment: .leading)
                        Text(l.title)
                            .font(.serif(16))
                            .foregroundStyle(isOpen ? Papel.ink.opacity(0.78) : Papel.faint)
                            .multilineTextAlignment(.leading)
                        Spacer(minLength: 8)
                        if l.isCompleted {
                            Text("✓").font(.serif(16)).foregroundStyle(Papel.teal)
                        } else if l.isCurrent {
                            HStack(spacing: 6) {
                                Circle().fill(Papel.verm).frame(width: 6, height: 6)
                                MonoLabel("\(l.chunksSettled)/\(l.chunksTotal)", color: Papel.mute, size: 9)
                            }
                        } else {
                            MonoLabel("\(l.chunksKnown)/\(l.chunksTotal)", color: Papel.faint, size: 9)
                        }
                    }
                    .padding(.leading, 20)
                    .padding(.top, 9)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!isOpen)
                .accessibilityLabel("Lesson \(l.number), \(l.title), \(l.isCompleted ? "completed" : isOpen ? "open" : "locked")")
            }

            Button { engine.enter(scene.key) } label: {
                MonoLabel(cta, color: Papel.verm).padding(.leading, 20).padding(.top, 14).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.vertical, 20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
    }
}

// MARK: - progress: an almanac page

/// Twenty printed ticks; the first few in teal.
struct TickBar: View {
    let fraction: Double
    var body: some View {
        Canvas { context, size in
            let n = 20
            let filled = Int((max(0, min(1, fraction)) * Double(n)).rounded())
            let gap = size.width / CGFloat(n)
            for i in 0..<n {
                let rect = CGRect(x: CGFloat(i) * gap, y: 0, width: i < filled ? 2 : 1, height: size.height)
                context.fill(Path(rect), with: .color(i < filled ? Papel.teal : Papel.faint))
            }
        }
        .frame(width: 92, height: 12)
        .accessibilityLabel("\(Int(fraction * 100)) percent")
    }
}

struct AlmanacPage: View {
    @Environment(Engine.self) private var engine
    var embedded = false

    private struct Phrase: Identifiable {
        let id: String
        let text: String
        let score: Int
        let due: Bool
        let reps: Int
        let tier: String
    }

    private var phrases: [Phrase] {
        engine.lesson["chunks"].dict.compactMap { id, c -> Phrase? in
            guard c["track"].string == "prod_and_comp" else { return nil }
            let p = c["fsrs_p"], k = c["fsrs_c"]
            let slots = engine.lesson["slots"]
            var text = c["text_es"].string ?? ""
            while let r = text.range(of: #"\{\w+\}"#, options: .regularExpression) {
                text.replaceSubrange(r, with: slots[String(text[r].dropFirst().dropLast())][0].string ?? "…")
            }
            return Phrase(
                id: id, text: text,
                score: max(p["score"].int ?? 0, k["score"].int ?? 0),
                due: (p["due"].bool ?? false) || (k["due"].bool ?? false),
                reps: (p["reps"].int ?? 0) + (k["reps"].int ?? 0),
                tier: c["tier"].string ?? "")
        }
        .filter { $0.reps > 0 }
        .sorted { ($0.score, $1.text) > ($1.score, $0.text) }
    }

    private static let day: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "d MMM"
        return f
    }()

    var body: some View {
        let known = engine.scenes.reduce(0) { $0 + $1.knownPhrases }
        let total = engine.scenes.reduce(0) { $0 + $1.totalPhrases }
        let due = engine.scenes.reduce(0) { $0 + $1.due }
        VStack(alignment: .leading, spacing: 0) {
            PageHeader(left: "Almanac", right: embedded ? Self.day.string(from: .now) : "Done") {} rightAction: { engine.done() }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(alignment: .top, spacing: 0) {
                        VStack(alignment: .leading, spacing: 8) {
                            MonoLabel("Phrases known", color: Papel.mute)
                            (Text("\(known)").font(.serif(74, weight: 300, display: true)) + Text(" of \(total)").font(.serif(19, italic: true)).foregroundColor(Papel.mute))
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 22)
                        Rectangle().fill(Papel.ink).frame(width: 1)
                        VStack(alignment: .leading, spacing: 8) {
                            MonoLabel("Due today", color: Papel.mute)
                            Text("\(due)").font(.serif(74, weight: 300, display: true))
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 22)
                        .padding(.leading, 18)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .overlay(alignment: .top) { Rule() }
                    .overlay(alignment: .bottom) { Rule() }
                    .padding(.top, 22)

                    HStack {
                        MonoLabel("Scene", color: Papel.mute, size: 9)
                        Spacer()
                        MonoLabel("Known", color: Papel.mute, size: 9).frame(width: 62, alignment: .leading)
                        MonoLabel("Share", color: Papel.mute, size: 9).frame(width: 92, alignment: .leading)
                        MonoLabel("%", color: Papel.mute, size: 9).frame(width: 34, alignment: .trailing)
                    }
                    .padding(.top, 30)
                    .padding(.bottom, 8)
                    Rule()
                    ForEach(engine.scenes) { scene in
                        let share = scene.totalPhrases > 0 ? Double(scene.knownPhrases) / Double(scene.totalPhrases) : 0
                        HStack {
                            Text(scene.name).font(.serif(18))
                            Spacer()
                            (Text("\(scene.knownPhrases)").font(.serif(18)) + Text("/\(scene.totalPhrases)").font(.serif(12)).foregroundColor(Papel.mute))
                                .frame(width: 62, alignment: .leading)
                            TickBar(fraction: share)
                            Text("\(Int((share * 100).rounded()))").font(.serif(18)).frame(width: 34, alignment: .trailing)
                        }
                        .padding(.vertical, 8)
                        .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
                    }

                    if !phrases.isEmpty {
                        HStack {
                            MonoLabel("Memory strength · \(engine.sceneName)", color: Papel.mute, size: 9)
                            Spacer()
                            MonoLabel("%", color: Papel.mute, size: 9)
                        }
                        .padding(.top, 34)
                        .padding(.bottom, 8)
                        Rule()
                        ForEach(phrases) { phrase in
                            HStack {
                                Text(phrase.text).font(.serif(16)).lineLimit(1)
                                if phrase.due { MonoLabel("Due", color: Papel.verm, size: 8.5) }
                                if !phrase.tier.isEmpty { MonoLabel(phrase.tier, color: Papel.faint, size: 8.5) }
                                Spacer(minLength: 8)
                                TickBar(fraction: Double(phrase.score) / 100)
                                Text("\(phrase.score)").font(.serif(16)).frame(width: 34, alignment: .trailing)
                            }
                            .padding(.vertical, 7)
                            .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
                        }
                    }
                }
                .padding(.bottom, 30)
            }
            .scrollIndicators(.hidden)
        }
        .padding(.horizontal, embedded ? 12 : 28)
    }
}

// MARK: - settings

struct SettingsPage: View {
    @Environment(Engine.self) private var engine
    var embedded = false
    @State private var address = API.server
    @State private var margin = 6.0
    @State private var confirmReset = false
    @State private var note = ""
    /// The zip of recorded sessions made for the share sheet (phone).
    @State private var exportURL: URL?
    @State private var exportNote = ""

    /// Session replay: the recorded sessions as one zip, to send to the Mac (its replay page opens
    /// the unzipped folder with "Open…").
    private func prepareExport() {
        exportNote = "Preparing…"
        let source = Backend.sessionsDirectory
        Task.detached {
            var made: URL?
            if !SessionLog.folders(in: source).isEmpty {
                var failure: NSError?
                // Reading a folder "for uploading" hands back a zip of it
                NSFileCoordinator().coordinate(readingItemAt: source, options: .forUploading, error: &failure) { zip in
                    let dest = FileManager.default.temporaryDirectory.appendingPathComponent("Habla-sessions.zip")
                    try? FileManager.default.removeItem(at: dest)
                    if (try? FileManager.default.copyItem(at: zip, to: dest)) != nil { made = dest }
                }
            }
            let url = made
            await MainActor.run {
                exportURL = url
                exportNote = url == nil ? "No sessions recorded yet." : ""
            }
        }
    }

    private func row<Content: View>(_ title: String, _ detail: String, @ViewBuilder control: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.serif(20))
            if !detail.isEmpty { Text(detail).font(.serif(14, italic: true)).foregroundStyle(Papel.mute) }
            control()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 16)
        .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
    }

    private func toggle(_ on: Bool, _ action: @escaping (Bool) -> Void) -> some View {
        HStack(spacing: 18) {
            ForEach([true, false], id: \.self) { value in
                Button { action(value) } label: {
                    MonoLabel(value ? "On" : "Off", color: on == value ? Papel.ink : Papel.faint)
                        .padding(.bottom, 3)
                        .overlay(alignment: .bottom) { if on == value { Rule(color: Papel.verm) } }
                        .padding(.vertical, 6)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func choice(_ labels: [String: String], order: [String], current: String, _ action: @escaping (String) -> Void) -> some View {
        HStack(spacing: 18) {
            ForEach(order, id: \.self) { key in
                Button { action(key) } label: {
                    MonoLabel(labels[key] ?? key, color: current == key ? Papel.ink : Papel.faint)
                        .padding(.bottom, 3)
                        .overlay(alignment: .bottom) { if current == key { Rule(color: Papel.verm) } }
                        .padding(.vertical, 6)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    /// How hard an entry may be. It follows how the learner is doing; the setting chooses the success rate it aims for.
    private var challengeNote: String {
        let aim = ["gentle": 90, "stretch": 75][engine.settings["challenge"].string ?? ""] ?? 82
        let level = engine.settings["budget_p"].double ?? 4
        return "Entries get longer as you get them right, aiming for about \(aim) in 100 right first time. Now at level \(String(format: "%.1f", level))."
    }

    private var paceNote: String {
        let cap = ["gentle": 4, "quick": 8][engine.settings["pace"].string ?? ""] ?? 6
        return "How many new phrases you learn at once: up to \(cap). A new one arrives when another has settled."
    }

    var body: some View {
        let asr = engine.status["asr"]
        VStack(alignment: .leading, spacing: 0) {
            PageHeader(left: "Settings", right: "Done") {} rightAction: { engine.done() }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    row("Cloud service", "Grading and conversations run here. Speech recognition and your progress stay on this device.") {
                        HStack(spacing: 14) {
                            TextField(API.defaultServer, text: $address)
                                .textFieldStyle(.plain)
                                .font(.mono(14, weight: .regular))
                                .autocorrectionDisabled()
                                #if os(iOS)
                                .textInputAutocapitalization(.never)
                                .keyboardType(.URL)
                                #endif
                            TextLink("Connect", color: Papel.verm) {
                                API.server = address
                                Task { await engine.boot() }
                            }
                        }
                    }

                    row("Speech recognition", note.isEmpty ? "Only one model is kept in memory." : note) {
                        HStack(spacing: 18) {
                            ForEach(asr["available"].array.indices, id: \.self) { i in
                                let e = asr["available"][i]
                                let key = e["key"].string ?? ""
                                let current = key == asr["key"].string
                                Button {
                                    guard !current else { return }
                                    note = "Loading \(e["label"].string ?? key)…"
                                    Task {
                                        await engine.saveSettings(["asr_engine": key])
                                        note = ""
                                    }
                                } label: {
                                    MonoLabel(e["label"].string ?? key, color: current ? Papel.ink : Papel.mute, size: 9.5)
                                        .padding(.bottom, 3)
                                        .overlay(alignment: .bottom) { if current { Rule(color: Papel.verm) } }
                                        .padding(.vertical, 6)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(!(e["installed"].bool ?? false))
                            }
                        }
                    }

                    row("Steering", "How far recognition leans toward the answer it expects. 0 is off; 6 is balanced.") {
                        HStack(spacing: 14) {
                            Slider(value: $margin, in: 0...20, step: 0.5) { editing in
                                if !editing { Task { await engine.saveSettings(["asr_margin": margin]) } }
                            }
                            .tint(Papel.verm)
                            Text(String(format: "%.1f", margin)).font(.mono(13)).frame(width: 40, alignment: .trailing)
                        }
                    }

                    row("Language lock", "Keep the transcript in the language the entry expects.") {
                        toggle(engine.settings["asr_lang_lock"].bool ?? true) { on in
                            Task { await engine.saveSettings(["asr_lang_lock": on]) }
                        }
                    }

                    row("Challenge", challengeNote) {
                        choice(["gentle": "Gentle", "steady": "Steady", "stretch": "Stretch"], order: ["gentle", "steady", "stretch"],
                               current: engine.settings["challenge"].string ?? "steady") { key in
                            Task { await engine.saveSettings(["challenge": key]) }
                        }
                    }

                    row("First practice", "How many times a new phrase is practised on its own before it only appears in full sentences and exchanges. Automatic is once, and twice while you are getting fewer than about nine in ten right.") {
                        choice(["auto": "Automatic", "one": "Once", "two": "Twice"], order: ["auto", "one", "two"],
                               current: engine.settings["solo_practice"].string ?? "auto") { key in
                            Task { await engine.saveSettings(["solo_practice": key]) }
                        }
                    }

                    row("Listening", "Lines well within your reach are spoken quicker, with the sounds of the café behind them. Replays and repeats are always clear.") {
                        choice(["adaptive": "Real-world", "clear": "Clear audio"], order: ["adaptive", "clear"],
                               current: engine.settings["listening"].string ?? "adaptive") { key in
                            Task { await engine.saveSettings(["listening": key]) }
                        }
                    }

                    row("New material", paceNote) {
                        choice(["gentle": "A few", "steady": "Steady", "quick": "Plenty"], order: ["gentle", "steady", "quick"],
                               current: engine.settings["pace"].string ?? "steady") { key in
                            Task { await engine.saveSettings(["pace": key]) }
                        }
                    }

                    row("New phrases first", "See and hear each new phrase (and say the ones you will use) before any entry uses it.") {
                        toggle(engine.settings["explainer_new"].string != "after") { on in
                            Task { await engine.saveSettings(["explainer_new": on ? "before" : "after"]) }
                        }
                    }

                    row("Characters", Stage.shared.variant.note) {
                        choice(Dictionary(uniqueKeysWithValues: Stage.variants.map { ($0.id, $0.label) }),
                               order: Stage.variants.map(\.id), current: Stage.shared.variant.id) { key in
                            Stage.shared.setVariant(key)
                        }
                    }

                    row("Light", "Raised puts a warmer key light higher and more to the side: the skin prints as skin, and the nose shows its bridge and the shadow under its tip.") {
                        choice(["original": "Original", "raised": "Raised"], order: ["original", "raised"],
                               current: Stage.shared.light) { key in
                            Stage.shared.setLight(key)
                        }
                    }

                    row("Try the acting", "Play each state on the plate to compare the studies.") {
                        VStack(alignment: .leading, spacing: 4) {
                            choice(["marta": "Marta", "julio": "Julio", "carmen": "Carmen"], order: ["marta", "julio", "carmen"],
                                   current: Stage.shared.characterKey) { key in
                                Stage.shared.setCharacter(key)
                            }
                            HStack(spacing: 18) {
                                ForEach([("talk", "Talk"), ("listen", "Listen"), ("right", "Right"), ("missed", "Missed"),
                                         ("think", "Think"), ("idle", "Idle")], id: \.0) { key, label in
                                    Button { Stage.shared.preview(key) } label: {
                                        MonoLabel(label, color: Papel.verm)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 6)
                                            .overlay(Rectangle().stroke(Papel.verm, lineWidth: 1))
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }

                    row("Session replay", "Each practice session is recorded on this device: what was asked and why, your recording, and how it was graded. The last \(SessionLog.keep) sessions are kept; nothing is sent anywhere."
                        + (exportNote.isEmpty ? "" : " " + exportNote)) {
                        HStack(spacing: 22) {
                            toggle(engine.settings["session_replay"].bool ?? true) { on in
                                Task { await engine.saveSettings(["session_replay": on]) }
                            }
                            #if os(macOS)
                            TextLink("Open replay", color: Papel.verm) { engine.openReplay() }
                            #else
                            if let exportURL {
                                ShareLink(item: exportURL) {
                                    MonoLabel("Share Habla-sessions.zip", color: Papel.verm, size: 11.5)
                                        .padding(.bottom, 4)
                                        .overlay(alignment: .bottom) { Rectangle().fill(Papel.verm).frame(height: 1) }
                                }
                            } else {
                                TextLink("Export sessions", color: Papel.verm) { prepareExport() }
                            }
                            #endif
                        }
                    }

                    row("Progress", "") {
                        TextLink("Reset all progress", color: Papel.verm) { confirmReset = true }
                    }
                }
                .padding(.bottom, 30)
            }
            .scrollIndicators(.hidden)
        }
        .padding(.horizontal, embedded ? 12 : 28)
        .onAppear { margin = engine.settings["asr_margin"].double ?? 6.0 }
        .confirmationDialog("Reset all progress in every scene?", isPresented: $confirmReset, titleVisibility: .visible) {
            Button("Reset", role: .destructive) { Task { await engine.resetProgress() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This clears every phrase’s memory strength and cannot be undone.")
        }
    }
}
