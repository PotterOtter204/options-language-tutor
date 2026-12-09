import SwiftUI

/// The feed: the current entry set large, what follows listed like a contents page, and the mic.
struct FeedPage: View {
    @Environment(Engine.self) private var engine
    /// On a wide window the plate has its own page, so entries never make room for it here.
    let wide: Bool
    /// Height the plate takes at the top of a phone page, below the status bar.
    let plateSpace: CGFloat

    private var onPlate: Bool { plateSpace > 0 }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if onPlate {
                Color.clear.frame(height: plateSpace)
            } else if engine.previewing {
                PageHeader(left: engine.feedTitle + (wide ? "" : " ▾"), right: "Nothing recorded") { engine.show(.home) }
            } else if engine.lessons.isEmpty {
                PageHeader(left: engine.sceneName + (wide ? "" : " ▾"), right: "\(engine.dueCount) due") {
                    engine.show(.home)
                } rightAction: {
                    engine.show(.almanac)
                }
            } else {
                FeedHeader(wide: wide)
            }

            Group {
                switch engine.card {
                case .loading: Color.clear
                case .failed(let message): FailedView(message: message)
                case .intro(let intro): IntroView(intro: intro)
                case .drill(let drill):
                    if drill.onStage { CharacterDrillView(drill: drill, wide: wide) } else { RecallView(drill: drill) }
                case .offer(let offer): OfferView(offer: offer)
                case .role(let role): RoleView(role: role)
                case .miniRoleplay(let mini): MiniRoleplayView(mini: mini, wide: wide)
                case .comprehension(let comp): ComprehensionView(comp: comp, underPlate: onPlate)
                case .lessonDone(let done): LessonDoneView(done: done)
                case .roleDone(let title, let phrases): RoleDoneView(title: title, phrases: phrases)
                case .practiseFirst(let phrases): PractiseFirstView(phrases: phrases)
                case .testDone: TestDoneView()
                case .fin: FinView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

            if engine.mic == .listening, engine.hintLevel < 2, !engine.currentHints.isEmpty {
                TextLink(engine.hintLevel == 0 ? "Hint" : "Show answer", color: Papel.mute) { engine.hintTapped() }
                    .frame(maxWidth: .infinity)
            }
            if engine.showsDock { Dock().padding(.top, 8) }
        }
        .padding(.horizontal, 28)
        .padding(.bottom, 10)
    }
}

struct PageHeader: View {
    let left: String
    let right: String
    var leftAction: () -> Void = {}
    var rightAction: () -> Void = {}

    init(left: String, right: String, leftAction: @escaping () -> Void = {}, rightAction: @escaping () -> Void = {}) {
        self.left = left
        self.right = right
        self.leftAction = leftAction
        self.rightAction = rightAction
    }

    var body: some View {
        HStack {
            Button(action: leftAction) { MonoLabel(left).padding(.vertical, 12).contentShape(Rectangle()) }
            Spacer()
            Button(action: rightAction) { MonoLabel(right, color: Papel.mute).padding(.vertical, 12).contentShape(Rectangle()) }
        }
        .buttonStyle(.plain)
        .padding(.top, 6)
        .overlay(alignment: .bottom) { Rule() }
    }
}

/// The feed's running head in a scene with lessons: the scene, then the lesson (a menu of the
/// unit's lessons), then what is due.
struct FeedHeader: View {
    @Environment(Engine.self) private var engine
    let wide: Bool

    var body: some View {
        let open = LessonInfo.openIDs(engine.lessons)
        HStack(spacing: 8) {
            Button { engine.show(.home) } label: {
                MonoLabel(engine.sceneName + (wide ? "" : " ▾")).padding(.vertical, 12).contentShape(Rectangle())
            }
            Menu {
                ForEach(engine.lessons) { l in
                    Button {
                        engine.selectLesson(l.id)
                    } label: {
                        Text("\(l.number). \(l.title)" + (l.isCompleted ? "  ✓" : l.id == engine.activeLesson?.id ? "  ●" : ""))
                    }
                    .disabled(!open.contains(l.id))
                }
                if engine.selectedLessonId != nil {
                    Divider()
                    Button("Back to my lesson") { engine.selectLesson(nil) }
                }
            } label: {
                MonoLabel("· " + engine.lessonBadge, color: Papel.verm).padding(.vertical, 12).contentShape(Rectangle())
            }
            .menuStyle(.button)
            .menuIndicator(.hidden)
            .fixedSize()
            .accessibilityLabel("Choose a lesson")
            Spacer()
            Button { engine.show(.almanac) } label: {
                MonoLabel("\(engine.dueCount) due", color: Papel.mute).padding(.vertical, 12).contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .padding(.top, 6)
        .overlay(alignment: .bottom) { Rule() }
    }
}

private struct EntryLabel: View {
    @Environment(Engine.self) private var engine
    let kind: String
    var body: some View {
        MonoLabel("No. \(engine.number) — \(kind)", color: Papel.verm).padding(.top, 34)
    }
}

/// What the recogniser has heard so far, with a caret while it is still listening.
struct LiveLine: View {
    @Environment(Engine.self) private var engine
    var label = "Hearing"
    var size: CGFloat = 16

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            MonoLabel(label, color: Papel.mute)
            TimelineView(.periodic(from: .now, by: 0.5)) { context in
                let on = Int(context.date.timeIntervalSinceReferenceDate * 2) % 2 == 0
                (Text(engine.liveText.lowercased())
                    + Text(engine.mic == .listening && !engine.liveSettled ? "▏" : "").foregroundColor(on ? Papel.verm : .clear))
                    .font(.mono(size, weight: .regular))
                    .lineSpacing(4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private func headline(_ text: String, large: CGFloat = 46) -> CGFloat {
    text.count > 46 ? large * 0.62 : text.count > 26 ? large * 0.78 : large
}

/// The help the learner has asked for so far on this entry.
struct HintLines: View {
    @Environment(Engine.self) private var engine
    let hints: [String]
    /// The answer is in English (listening): the nudge is the Spanish line, the answer set in italic.
    /// Otherwise the nudge is the shape of the Spanish answer, set in mono.
    let listen: Bool
    /// An English pointer shown with the first hint (mini-roleplay turns).
    var lead: String = ""

    init(hints: [String], listen: Bool, lead: String = "") {
        self.hints = hints
        self.listen = listen
        self.lead = lead
    }

    init(drill: DrillCard) {
        self.init(hints: drill.hints, listen: drill.type == "listen" || drill.type == "hear_check", lead: drill.hintLead)
    }

    var body: some View {
        let shown = Array(hints.prefix(engine.hintLevel).enumerated())
        if !shown.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                MonoLabel(engine.hintLevel == 1 ? "Hint · counts half" : "Answer shown · not counted", color: Papel.teal, size: 9.5)
                if !lead.isEmpty { Text(lead).font(.serif(16, italic: true)).foregroundStyle(Papel.mute) }
                ForEach(shown, id: \.offset) { i, text in
                    if !listen && i == 0 {
                        Text(text).font(.mono(15, weight: .regular)).lineSpacing(5)
                    } else {
                        Text(text).font(.serif(21, italic: listen && i == 1)).foregroundStyle(i == 1 ? Papel.teal : Papel.ink)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: - new phrase

struct IntroView: View {
    @Environment(Engine.self) private var engine
    let intro: IntroCard

    /// Words take ink as they are heard.
    private var inked: AttributedString {
        let words = intro.phrase.split(separator: " ").map(String.init)
        var reached = words.count
        if intro.status == .saying {
            let heard = plain(engine.liveText).split(separator: " ").map(String.init)
            var at = 0
            reached = 0
            for (i, w) in words.enumerated() {
                let p = plain(w)
                if p.isEmpty { continue }
                guard let hit = heard[at...].firstIndex(of: p) else { break }
                at = hit + 1
                reached = i + 1
            }
        }
        var out = AttributedString()
        for (i, w) in words.enumerated() {
            var part = AttributedString(i == 0 ? w : " " + w)
            part.foregroundColor = i < reached ? Papel.ink : Papel.faint
            out += part
        }
        return out
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            EntryLabel(kind: intro.listenOnly ? "New phrase · to recognise" : "New phrase")
            Text(inked)
                .font(.serif(headline(intro.phrase), display: true))
                .tracking(-1)
                .tightLeading()
                .padding(.top, 16)
                .animation(.easeOut(duration: 0.18), value: engine.liveText)
            Rule().frame(width: 34).padding(.top, 22).padding(.bottom, 16)
            Text(intro.english).font(.serif(19, italic: true)).foregroundStyle(Papel.mute)
            if !intro.note.isEmpty {
                Text(intro.note).font(.serif(14)).foregroundStyle(Papel.mute).padding(.top, 10)
            }
            if intro.status == .saying {
                LiveLine().padding(.top, 30)
            } else if intro.status == .again {
                MonoLabel("Listen once more", color: Papel.verm).padding(.top, 30)
            } else if intro.listenOnly {
                MonoLabel("Just listen · you will hear this, not say it", color: Papel.mute).padding(.top, 30)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topTrailing) {
            if intro.status == .right { StampMark(text: "Right", color: Papel.teal).padding(.top, 18) }
        }
    }
}

// MARK: - recall

/// What was said, with the words that are not in the model line struck through.
private func proofread(_ said: String, against model: String) -> AttributedString {
    let wanted = Set(plain(model).split(separator: " ").map(String.init))
    var out = AttributedString()
    for (i, w) in said.split(separator: " ").map(String.init).enumerated() {
        var part = AttributedString(i == 0 ? w : " " + w)
        if !wanted.contains(plain(w)) {
            part.strikethroughStyle = .single
            part.foregroundColor = Papel.verm
        }
        out += part
    }
    return out
}

private struct StampOverlay: View {
    let stamp: Stamp?
    var body: some View {
        switch stamp {
        case .right: StampMark(text: "Right", color: Papel.teal)
        case .almost: StampMark(text: "Almost", color: Papel.ink, angle: -4)
        case .missed: StampMark(text: "Missed", color: Papel.verm, angle: 5)
        case nil: EmptyView()
        }
    }
}

struct RecallView: View {
    @Environment(Engine.self) private var engine
    let drill: DrillCard

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            EntryLabel(kind: drill.header ?? "Recall")
            // The plan as tags when there is one: never a sentence to translate word for word
            if let plan = drill.stateCard {
                StateCardView(stateCard: plan, compact: drill.answer != nil).padding(.top, 14)
            } else {
                Text(drill.prompt).font(.serif(24, italic: true)).tightLeading(0.98).padding(.top, 14)
            }

            if let title = drill.title { MonoLabel(title, color: Papel.verm).padding(.top, 22) }

            if drill.stamp != nil, drill.stamp != .right, !drill.said.isEmpty, let answer = drill.answer {
                Text(proofread(drill.said, against: answer))
                    .font(.serif(21))
                    .foregroundStyle(Papel.mute)
                    .padding(.top, 14)
            }
            if let answer = drill.answer {
                Rule().frame(width: 34).padding(.top, 20).padding(.bottom, 16)
                if drill.stamp != .right { MonoLabel("Model", color: Papel.mute).padding(.bottom, 10) }
                Text(answer)
                    .font(.serif(headline(answer, large: 42), display: true))
                    .tracking(-0.9)
                    .tightLeading()
                if drill.stamp == .right {
                    LiveLine(label: "You said").padding(.top, 24)
                }
            } else if drill.title == nil, engine.mic != .hidden {
                HintLines(drill: drill).padding(.top, 22)
                LiveLine().padding(.top, 26)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topTrailing) { StampOverlay(stamp: drill.stamp).padding(.top, 18) }
    }
}

// MARK: - with the character

struct CharacterDrillView: View {
    @Environment(Engine.self) private var engine
    let drill: DrillCard
    let wide: Bool

    var body: some View {
        let header = drill.header ?? (drill.type == "listen" ? "Listen · in English" : "Reply · in Spanish")
        VStack(alignment: .leading, spacing: 0) {
            if wide {
                EntryLabel(kind: header)
            } else {
                HStack(alignment: .firstTextBaseline) {
                    MonoLabel(drill.speaker ?? engine.cast.name, color: Papel.verm)
                    Spacer(minLength: 8)
                    if drill.header != nil { MonoLabel(header, color: Papel.mute, size: 9.5) }
                }
                .padding(.top, 18)
            }
            if drill.answer == nil, let conditions = drill.conditions {
                ConditionsTag(text: conditions).padding(.top, 6)
            }

            if let answer = drill.answer {
                if let title = drill.title { MonoLabel(title, color: Papel.verm).padding(.top, 14) }
                if drill.misheard, let cue = drill.cueEs {
                    // A comprehension miss: the line that was misunderstood comes first, then the answer it wanted
                    CueLines(es: cue, en: drill.cueEn, name: engine.cast.name, prominent: true).padding(.top, 12)
                    MonoLabel("You could say", color: Papel.mute, size: 9.5).padding(.top, 16)
                }
                Text(answer)
                    .font(.serif(headline(answer, large: wide ? 38 : 31), display: true))
                    .tracking(-0.6)
                    .tightLeading(0.98)
                    .padding(.top, drill.stamp == nil ? 10 : (drill.misheard ? 8 : 26))
                if let gloss = drill.gloss {
                    Text(gloss).font(.serif(18, italic: true)).foregroundStyle(Papel.mute).padding(.top, 8)
                }
                if !drill.said.isEmpty, drill.stamp != .right {
                    MonoLabel("You said", color: Papel.mute).padding(.top, 18)
                    Text(drill.said.lowercased()).font(.mono(15, weight: .regular)).padding(.top, 8)
                }
                if drill.coupled, !drill.misheard, let cue = drill.cueEs {
                    // Understood (or a production slip): a quiet reminder of what the character said
                    if drill.understood, drill.stamp != .right {
                        MonoLabel("Understood ✓", color: Papel.teal, size: 9.5).padding(.top, 16)
                    }
                    CueLines(es: cue, en: drill.cueEn, name: engine.cast.name, prominent: false).padding(.top, 12)
                }
            } else if drill.coupled || (drill.stateCard != nil && drill.title == nil) {
                // Rung 2: the plan is the prompt; the English of the answer is never printed before it is given
                if let title = drill.title {
                    Text(title).font(.serif(wide ? 30 : 25, italic: true)).tightLeading(0.98).padding(.top, 10)
                }
                if let plan = drill.stateCard {
                    // What to do with the plan, always in words: the tags alone do not say
                    if drill.title == nil, !drill.instruction.isEmpty {
                        Text(drill.instruction).font(.serif(wide ? 24 : 20, italic: true)).tightLeading(0.98).padding(.top, 10)
                    }
                    StateCardView(stateCard: plan, compact: !wide).padding(.top, 12)
                } else if !drill.prompt.isEmpty {
                    Text(drill.prompt).font(.serif(wide ? 30 : 25, italic: true)).tightLeading(0.98).padding(.top, 10)
                }
                if drill.title == nil, engine.mic != .hidden {
                    HintLines(drill: drill).padding(.top, 12)
                    LiveLine(size: wide ? 18 : 15).padding(.top, wide ? 22 : 14)
                }
            } else {
                Text(drill.title ?? drill.prompt)
                    .font(.serif(wide ? 30 : 25, italic: true))
                    .tightLeading(0.98)
                    .padding(.top, 10)
                if drill.title == nil, engine.mic != .hidden {
                    HintLines(drill: drill).padding(.top, 12)
                    LiveLine(size: wide ? 18 : 15).padding(.top, wide ? 26 : 16)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topTrailing) { StampOverlay(stamp: drill.stamp).padding(.top, wide ? 18 : 8) }
    }
}

/// What the character said on a Rung 2 entry, printed after the answer: set large after a
/// comprehension miss, small and muted as a confirmation otherwise.
private struct CueLines: View {
    let es: String
    let en: String?
    let name: String
    let prominent: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: prominent ? 4 : 2) {
            MonoLabel(name + " said", color: Papel.mute, size: 9)
            Text("“\(es)”")
                .font(.serif(prominent ? 22 : 15, display: prominent))
                .foregroundStyle(prominent ? Papel.ink : Papel.mute)
                .tightLeading()
            if let en, !en.isEmpty {
                Text(en).font(.serif(prominent ? 16 : 13, italic: true)).foregroundStyle(Papel.mute)
            }
        }
        .padding(.leading, prominent ? 10 : 0)
        .overlay(alignment: .leading) {
            if prominent { Rectangle().fill(Papel.verm).frame(width: 2) }
        }
    }
}

/// The invitation before a conversation, mission, mini-roleplay or listening conversation.
struct OfferView: View {
    @Environment(Engine.self) private var engine
    let offer: OfferCard

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MonoLabel(offer.kindLabel, color: Papel.verm).padding(.top, 24)
            Text(offer.title).font(.serif(headline(offer.title, large: 30), display: true)).tracking(-0.6).tightLeading().padding(.top, 12)
            if !offer.brief.isEmpty {
                Text(offer.brief).font(.serif(18, italic: true)).foregroundStyle(Papel.mute).padding(.top, 10)
            }
            if let plan = offer.stateCard { StateCardView(stateCard: plan).padding(.top, 16) }
            if !offer.goals.isEmpty {
                VStack(alignment: .leading, spacing: 7) {
                    ForEach(Array(offer.goals.enumerated()), id: \.offset) { i, goal in
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text("\(i + 1)").font(.serif(15, italic: true)).foregroundStyle(Papel.verm).frame(width: 14, alignment: .leading)
                            Text(goal).font(.serif(16)).foregroundStyle(Papel.ink.opacity(0.78))
                        }
                    }
                }
                .padding(.top, 16)
            }
            HStack(spacing: 28) {
                TextLink(offer.primaryLabel, color: Papel.verm) { engine.choose(1) }
                if !offer.secondaryLabel.isEmpty { TextLink(offer.secondaryLabel) { engine.choose(2) } }
            }
            .padding(.top, 20)
        }
    }
}

/// Goals, printed like price tags.
struct GoalTags: View {
    let goals: [Goal]

    var body: some View {
        FlowRow(spacing: 6) {
            ForEach(goals) { goal in
                Text((goal.done ? "✓ " : "") + goal.label.uppercased())
                    .font(.mono(9.5))
                    .tracking(1.2)
                    .strikethrough(goal.done)
                    .foregroundStyle(goal.done ? Papel.mute : Papel.ink)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .overlay(Rectangle().stroke(goal.done ? Papel.hairline : Papel.ink, lineWidth: 1))
            }
        }
    }
}

/// The learner's pocket state card: what they want (facts), what they think (stances) and what they
/// still mean to bring up (agenda), as terse tags printed like a docket. On a pivot's second beat the
/// tags that switched are printed in vermilion.
struct StateCardView: View {
    let stateCard: StateCard
    var compact = false

    private struct Bucket: Identifiable {
        let id: String
        let label: String
        let tags: [StateTag]
        let style: StateTagView.Style
    }

    private var buckets: [Bucket] {
        [
            Bucket(id: "facts", label: stateCard.title.isEmpty ? "Your plan" : stateCard.title, tags: stateCard.facts, style: .fact),
            Bucket(id: "stances", label: "Stance", tags: stateCard.stances, style: .stance),
            Bucket(id: "agenda", label: "Also", tags: stateCard.agenda, style: .agenda),
        ].filter { !$0.tags.isEmpty }
    }

    var body: some View {
        let shown = buckets
        VStack(alignment: .leading, spacing: compact ? 8 : 12) {
            ForEach(shown) { b in
                VStack(alignment: .leading, spacing: compact ? 5 : 7) {
                    // Micro-headers only when there is more than one kind of tag to tell apart
                    if shown.count > 1 { MonoLabel(b.label, color: Papel.mute, size: compact ? 8.5 : 9) }
                    FlowRow(spacing: compact ? 5 : 6) {
                        ForEach(b.tags) { StateTagView(tag: $0, style: b.style, compact: compact) }
                    }
                }
            }
        }
        .padding(.horizontal, compact ? 10 : 14)
        .padding(.vertical, compact ? 9 : 13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(Rectangle().stroke(Papel.hairline, lineWidth: 1))
        .overlay(alignment: .topLeading) {
            // A short vermilion rule on the card's top edge, as on a docket
            Rectangle().fill(Papel.verm).frame(width: 22, height: 2).offset(x: compact ? 10 : 14, y: -1)
        }
        .animation(.easeOut(duration: 0.25), value: stateCard)
        .accessibilityElement(children: .combine)
    }
}

/// One tag on the state card.
struct StateTagView: View {
    enum Style { case fact, stance, agenda }
    let tag: StateTag
    let style: Style
    var compact = false

    var body: some View {
        let color = tag.changed ? Papel.verm : Papel.ink
        HStack(spacing: 6) {
            if let icon = tag.icon { Text(icon).font(.system(size: compact ? 12 : 14)) }
            Text(tag.label)
                .font(.serif(compact ? 14 : 16, italic: style == .stance))
                .foregroundStyle(color)
                .fixedSize()
        }
        .padding(.horizontal, compact ? 7 : 9)
        .padding(.vertical, compact ? 4 : 6)
        .background(tag.changed ? Papel.verm.opacity(0.07) : Color.clear)
        .overlay {
            switch style {
            case .agenda:
                Rectangle().stroke(color, style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
            default:
                Rectangle().stroke(tag.changed ? Papel.verm : (style == .stance ? Papel.mute : Papel.ink),
                                   lineWidth: tag.changed ? 1.5 : 1)
            }
        }
        .overlay(alignment: .topTrailing) {
            if tag.changed { Circle().fill(Papel.verm).frame(width: 5, height: 5).offset(x: 2.5, y: -2.5) }
        }
        .accessibilityLabel(tag.changed ? "Changed: \(tag.label)" : tag.label)
    }
}

struct RoleView: View {
    @Environment(Engine.self) private var engine
    let role: RoleCard
    private static let rungs = ["Slower", "Show text", "Hint", "Say it with me"]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !role.missionTitle.isEmpty {
                MonoLabel(role.missionKind + " · " + role.missionTitle, color: Papel.verm, size: 9.5).padding(.top, 14)
                if !role.missionBrief.isEmpty {
                    Text(role.missionBrief).font(.serif(14, italic: true)).foregroundStyle(Papel.mute).lineLimit(2).padding(.top, 4)
                }
            }
            if let plan = role.stateCard {
                StateCardView(stateCard: plan, compact: true).padding(.top, role.missionTitle.isEmpty ? 16 : 10)
            }
            GoalTags(goals: role.goals).padding(.top, role.missionTitle.isEmpty && role.stateCard == nil ? 16 : 10)

            VStack(alignment: .leading, spacing: 6) {
                ForEach(role.hint) { line in
                    switch line.kind {
                    case .line: Text(line.text).font(.serif(24, display: true)).tracking(-0.4).tightLeading()
                    case .gloss: Text(line.text).font(.serif(16, italic: true)).foregroundStyle(Papel.mute)
                    case .tip: Text(line.text).font(.serif(15)).foregroundStyle(Papel.teal)
                    }
                }
            }
            .padding(.top, 14)

            if engine.mic != .hidden, !engine.liveText.isEmpty {
                Text(engine.liveText.lowercased()).font(.mono(15, weight: .regular)).padding(.top, 14)
            }
            Spacer(minLength: 8)

            HStack(spacing: 7) {
                ForEach(Array(Self.rungs.enumerated()), id: \.offset) { i, name in
                    if i > 0 { Circle().fill(Papel.verm).frame(width: 3, height: 3) }
                    Button { engine.ladderTapped(i) } label: {
                        MonoLabel(name, color: i > role.rung ? Papel.faint : i < role.rung ? Papel.mute : Papel.ink, size: 9.5)
                            .padding(.vertical, 10)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(i > role.rung || engine.mic != .listening)
                }
            }
            .frame(maxWidth: .infinity)

            // Always there, whatever the turn is doing: leave and practise what this conversation needs
            TextLink("Give up · practise first", color: Papel.mute) { engine.giveUpTapped() }
                .accessibilityLabel("Give up and practise these phrases first")
                .frame(maxWidth: .infinity)
        }
    }
}

struct RoleDoneView: View {
    @Environment(Engine.self) private var engine
    let title: String
    let phrases: [String]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MonoLabel(engine.cast.name, color: Papel.verm).padding(.top, 24)
            Text(title).font(.serif(32, display: true)).tracking(-0.6).padding(.top, 12)
            if !phrases.isEmpty {
                MonoLabel("Coming back in the feed", color: Papel.mute).padding(.top, 20)
                ForEach(phrases, id: \.self) { Text($0).font(.serif(17)).padding(.top, 6) }
            }
            HStack(spacing: 28) {
                TextLink("Continue", color: Papel.verm) { engine.choose(1) }
                TextLink("Again") { engine.choose(2) }
            }
            .padding(.top, 20)
        }
    }
}

// MARK: - a scripted exchange

/// One turn of a mini-roleplay: where the exchange is, what to say (in English), the help asked
/// for, and once answered, the model line.
struct MiniRoleplayView: View {
    @Environment(Engine.self) private var engine
    let mini: MiniRoleplayCard
    let wide: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                MonoLabel(wide ? mini.title : engine.cast.name, color: Papel.verm)
                Spacer(minLength: 8)
                if mini.closing == nil {
                    MonoLabel("Turn \(mini.turnIndex + 1) of \(mini.turnTotal)", color: Papel.mute, size: 9.5)
                }
            }
            .padding(.top, wide ? 24 : 16)
            if !mini.goals.isEmpty { GoalTags(goals: mini.goals).padding(.top, 10) }

            if let closing = mini.closing {
                Text(closing)
                    .font(.serif(headline(closing, large: wide ? 34 : 28), display: true))
                    .tracking(-0.5)
                    .tightLeading()
                    .padding(.top, 18)
                if let en = mini.closingEn, !en.isEmpty {
                    Text(en).font(.serif(17, italic: true)).foregroundStyle(Papel.mute).padding(.top, 8)
                }
            } else {
                // What the character said: printed only once asked for, or once answered
                if mini.showNpcText, !mini.npcEs.isEmpty {
                    Text("“\(mini.npcEs)”").font(.serif(18)).padding(.top, 14)
                    if mini.answer != nil, !mini.npcEn.isEmpty {
                        Text(mini.npcEn).font(.serif(14, italic: true)).foregroundStyle(Papel.mute).padding(.top, 2)
                    }
                }

                if let answer = mini.answer {
                    if let note = mini.note { MonoLabel(note, color: Papel.verm).padding(.top, 16) }
                    Text(answer)
                        .font(.serif(headline(answer, large: wide ? 36 : 30), display: true))
                        .tracking(-0.6)
                        .tightLeading(0.98)
                        .padding(.top, mini.note == nil ? 16 : 8)
                    if !mini.said.isEmpty, mini.stamp != .right {
                        MonoLabel("You said", color: Papel.mute).padding(.top, 16)
                        Text(mini.said.lowercased()).font(.mono(15, weight: .regular)).padding(.top, 8)
                    }
                } else {
                    MonoLabel("Say in Spanish", color: Papel.mute, size: 9.5).padding(.top, 16)
                    Text(mini.promptEn)
                        .font(.serif(wide ? 28 : 24, italic: true))
                        .tightLeading(0.98)
                        .padding(.top, 6)
                    if let note = mini.note { MonoLabel(note, color: Papel.verm).padding(.top, 12) }
                    if engine.mic != .hidden {
                        HintLines(hints: mini.hints, listen: false, lead: mini.hintEn).padding(.top, 12)
                        LiveLine(size: wide ? 18 : 15).padding(.top, wide ? 22 : 14)
                    }
                }
            }

            Spacer(minLength: 8)
            HStack(spacing: 28) {
                if mini.closing == nil, mini.answer == nil, mini.attempt > 0, engine.mic == .listening {
                    TextLink("Skip turn", color: Papel.mute) { engine.skipTurnTapped() }
                }
                if mini.closing == nil {
                    TextLink("Leave", color: Papel.mute) { engine.leaveTapped() }
                        .accessibilityLabel("Leave this exchange and go back to the feed")
                }
            }
            .frame(maxWidth: .infinity)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topTrailing) { StampOverlay(stamp: mini.stamp).padding(.top, wide ? 52 : 40) }
    }
}

// MARK: - a conversation to listen to

/// How a line is heard when it is more than a quiet room: the background and the speed ("Busy café · quicker").
struct ConditionsTag: View {
    let text: String

    var body: some View {
        MonoLabel("≈ " + text, color: Papel.teal, size: 9.5)
            .accessibilityLabel("Listening conditions: \(text)")
    }
}

struct ComprehensionView: View {
    @Environment(Engine.self) private var engine
    let comp: ComprehensionCard
    /// On a phone the two speakers are on the plate above, so the page below is short.
    var underPlate = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            switch comp.phase {
            case .listening: listening
            case .question: question
            case .done: done
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var listening: some View {
        VStack(alignment: .leading, spacing: 0) {
            if underPlate {
                HStack(alignment: .firstTextBaseline) {
                    MonoLabel("Listen", color: Papel.verm)
                    Spacer(minLength: 8)
                    if let i = comp.activeLineIndex {
                        MonoLabel("Line \(i + 1) of \(comp.lines.count)", color: Papel.mute, size: 9.5)
                    }
                }
                .padding(.top, 16)
                Text(comp.title).font(.serif(22, display: true)).tracking(-0.4).tightLeading().lineLimit(2).padding(.top, 8)
                if let conditions = comp.conditions { ConditionsTag(text: conditions).padding(.top, 6) }
                Rule().padding(.top, 12)
            } else {
                EntryLabel(kind: "Listen")
                Text(comp.title).font(.serif(headline(comp.title, large: 30), display: true)).tracking(-0.6).tightLeading().padding(.top, 12)
                if !comp.setting.isEmpty {
                    Text(comp.setting).font(.serif(16, italic: true)).foregroundStyle(Papel.mute).padding(.top, 8)
                }
                if let conditions = comp.conditions { ConditionsTag(text: conditions).padding(.top, 8) }
                Rule().padding(.top, 18)
            }
            ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(comp.lines) { line in
                        let active = comp.activeLineIndex == line.id
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Circle()
                                .fill(active ? Papel.verm : .clear)
                                .overlay(Circle().stroke(active ? Papel.verm : (line.isNPC ? Papel.ink : Papel.mute), lineWidth: 1))
                                .frame(width: 7, height: 7)
                            VStack(alignment: .leading, spacing: 3) {
                                MonoLabel(line.speaker, color: active ? Papel.verm : (line.isNPC ? Papel.ink : Papel.mute), size: 9.5)
                                if comp.showTranscript {
                                    Text(line.textEs).font(.serif(17)).foregroundStyle(active ? Papel.ink : Papel.ink.opacity(0.78))
                                } else {
                                    Text(active ? "· · ·" : " ").font(.serif(17)).foregroundStyle(Papel.faint)
                                }
                            }
                        }
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .overlay(alignment: .bottom) { Rule(color: Papel.hairline) }
                        .animation(.easeOut(duration: 0.15), value: active)
                        .id(line.id)
                    }
                }
            }
            .scrollIndicators(.hidden)
            // The line being spoken stays in view
            .onChange(of: comp.activeLineIndex) { _, i in
                guard let i else { return }
                withAnimation(.easeOut(duration: 0.25)) { proxy.scrollTo(i, anchor: .center) }
            }
            }

            HStack(spacing: 24) {
                TextLink(comp.showTranscript ? "Hide transcript" : "Show transcript", color: Papel.mute) { engine.toggleTranscript() }
                if comp.playbackDone {
                    TextLink("Listen again") { engine.replayDialogueTapped() }
                }
            }
            .padding(.top, 8)
            if comp.playbackDone {
                TextLink("Answer questions →", color: Papel.verm) { engine.choose(1) }
            } else {
                MonoLabel("Listening…", color: Papel.mute, size: 9.5).padding(.vertical, 12)
            }
        }
    }

    private var question: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                EntryLabel(kind: "Question · in English")
                Spacer()
                MonoLabel("\(comp.questionIndex + 1) of \(comp.questionTotal)", color: Papel.mute, size: 9.5)
            }
            Text(comp.questionPrompt).font(.serif(26, italic: true)).tightLeading(0.98).padding(.top, 14)

            if let answer = comp.answer {
                if let note = comp.note { MonoLabel(note, color: Papel.verm).padding(.top, 18) }
                if !comp.said.isEmpty, comp.stamp != .right {
                    Text(comp.said.lowercased()).font(.mono(15, weight: .regular)).foregroundStyle(Papel.mute).padding(.top, 14)
                }
                Rule().frame(width: 34).padding(.top, 18).padding(.bottom, 14)
                Text(answer).font(.serif(headline(answer, large: 34), display: true)).tracking(-0.6).tightLeading()
                if let line = comp.evidence {
                    MonoLabel(line.speaker + " said", color: Papel.mute, size: 9.5).padding(.top, 18)
                    Text("“\(line.textEs)”").font(.serif(18)).padding(.top, 6)
                    if let gloss = comp.evidenceGloss, !gloss.isEmpty {
                        Text(gloss).font(.serif(15, italic: true)).foregroundStyle(Papel.mute).padding(.top, 3)
                    }
                }
            } else {
                if let note = comp.note { MonoLabel(note, color: Papel.verm).padding(.top, 14) }
                if engine.mic != .hidden {
                    HintLines(hints: comp.hints, listen: true).padding(.top, 14)
                    LiveLine().padding(.top, 20)
                }
                if engine.mic == .listening, engine.canReplay {
                    TextLink("Replay line", color: Papel.mute) { engine.replayTapped() }.padding(.top, 10)
                }
            }
        }
        .overlay(alignment: .topTrailing) { StampOverlay(stamp: comp.stamp).padding(.top, 52) }
    }

    private var done: some View {
        VStack(alignment: .leading, spacing: 0) {
            MonoLabel("Listening conversation", color: Papel.verm).padding(.top, 24)
            Text(comp.title).font(.serif(headline(comp.title, large: 32), display: true)).tracking(-0.6).tightLeading().padding(.top, 12)
            (Text("\(comp.correct)").font(.serif(54, weight: 300, display: true))
                + Text(" of \(comp.questionTotal) understood").font(.serif(18, italic: true)).foregroundColor(Papel.mute))
                .padding(.top, 14)
            TextLink("Continue →", color: Papel.verm) { engine.choose(1) }.padding(.top, 16)
        }
    }
}

// MARK: - a lesson completed

struct LessonDoneView: View {
    @Environment(Engine.self) private var engine
    let done: LessonDoneCard

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MonoLabel(done.unitDone ? "\(engine.sceneName) · unit complete" : "Lesson \(done.number) complete", color: Papel.verm)
                .padding(.top, 24)
            Text(done.unitDone ? "Unit complete!" : done.title)
                .font(.serif(headline(done.title, large: 34), display: true))
                .tracking(-0.7)
                .tightLeading()
                .padding(.top, 12)
            ZStack {
                Rule().frame(width: 60)
                Circle().fill(Papel.verm).frame(width: 9, height: 9).offset(x: -2)
                Circle().fill(Papel.teal).frame(width: 9, height: 9).offset(x: 3).blendMode(.multiply)
            }
            .frame(width: 60)
            .padding(.top, 20)
            if done.unitDone {
                Text("Every lesson done. From here the feed keeps what you know fresh, with a new mission now and then.")
                    .font(.serif(17, italic: true)).foregroundStyle(Papel.mute).padding(.top, 18)
            } else if let next = done.nextTitle {
                MonoLabel("Up next", color: Papel.mute, size: 9.5).padding(.top, 20)
                Text(next).font(.serif(20)).padding(.top, 6)
            }
            HStack(spacing: 28) {
                TextLink(done.primaryLabel, color: Papel.verm) { engine.choose(1) }
                if !done.secondaryLabel.isEmpty { TextLink(done.secondaryLabel) { engine.choose(2) } }
            }
            .padding(.top, 22)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topTrailing) { StampMark(text: "Done", color: Papel.teal).padding(.top, 18) }
    }
}

/// After giving up on a conversation: the phrases it needed, which the feed brings up next.
struct PractiseFirstView: View {
    @Environment(Engine.self) private var engine
    let phrases: [NeededPhrase]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MonoLabel(engine.cast.name, color: Papel.verm).padding(.top, 24)
            Text("Practise first").font(.serif(32, display: true)).tracking(-0.6).padding(.top, 12)
            Text("\(engine.cast.name) will be here when you know these.")
                .font(.serif(18, italic: true))
                .foregroundStyle(Papel.mute)
                .padding(.top, 10)
            if !phrases.isEmpty {
                MonoLabel("Coming up in the feed", color: Papel.mute).padding(.top, 22)
                ForEach(phrases) { p in
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(p.es).font(.serif(19))
                            if p.isNew { MonoLabel("New", color: Papel.teal, size: 9) }
                        }
                        if !p.en.isEmpty { Text(p.en).font(.serif(15, italic: true)).foregroundStyle(Papel.mute) }
                    }
                    .padding(.top, 10)
                }
            }
            TextLink("Practise", color: Papel.verm) { engine.choose(1) }
                .padding(.top, 20)
        }
    }
}

/// The end of a test lesson.
struct TestDoneView: View {
    @Environment(Engine.self) private var engine

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MonoLabel("Test lesson", color: Papel.verm).padding(.top, 34)
            Text("That is every type you picked").font(.serif(32, display: true)).tracking(-0.6).tightLeading().padding(.top, 12)
            Text("Nothing here was recorded: your phrases, lessons and schedule are as they were.")
                .font(.serif(17, italic: true))
                .foregroundStyle(Papel.mute)
                .padding(.top, 12)
            HStack(spacing: 28) {
                TextLink("Again", color: Papel.verm) { engine.choose(1) }
                TextLink("Home") { engine.choose(2) }
            }
            .padding(.top, 22)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The colophon: nothing left for now.
struct FinView: View {
    @Environment(Engine.self) private var engine
    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            Text("Fin.").font(.serif(88, italic: true, weight: 300, display: true))
            ZStack {
                Rule().frame(width: 60)
                Circle().fill(Papel.verm).frame(width: 9, height: 9).offset(x: -2)
                Circle().fill(Papel.teal).frame(width: 9, height: 9).offset(x: 3).blendMode(.multiply)
            }
            .padding(.top, 26)
            MonoLabel("\(engine.dueCount) due", color: Papel.mute).padding(.top, 26)
            Spacer()
            HStack(spacing: 28) {
                TextLink("Have a conversation", color: Papel.verm) { engine.choose(1) }
                TextLink("Home") { engine.show(.home) }
            }
            .padding(.bottom, 40)
        }
        .frame(maxWidth: .infinity)
    }
}

struct FailedView: View {
    @Environment(Engine.self) private var engine
    let message: String
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            MonoLabel("Erratum", color: Papel.verm).padding(.top, 34)
            Text("Something went wrong").font(.serif(34, display: true)).tracking(-0.7).padding(.top, 14)
            Text(message).font(.serif(18, italic: true)).foregroundStyle(Papel.mute).padding(.top, 14)
            HStack(spacing: 28) {
                TextLink(engine.previewing ? "Home" : "Try again", color: Papel.verm) {
                    if engine.previewing { engine.show(.home) } else { engine.enter(engine.sceneKey) }
                }
                TextLink("Settings") { engine.show(.settings) }
            }
            .padding(.top, 22)
        }
    }
}

// MARK: - the mic

struct Dock: View {
    @Environment(Engine.self) private var engine

    var body: some View {
        let listening = engine.mic == .listening
        ZStack(alignment: .bottom) {
            HStack(spacing: 24) {
                RoundButton(symbol: "arrow.counterclockwise", label: "Say it again") { engine.resetTapped() }
                    .opacity(listening ? 1 : 0)
                    .keyboardShortcut(.escape, modifiers: [])
                MicButton()
                RoundButton(symbol: "speaker.wave.2", label: "Hear it again") { engine.replayTapped() }
                    .opacity(listening && engine.canReplay ? 1 : 0)
            }
            .frame(maxWidth: .infinity)
            Text("\(engine.number)").font(.serif(15, italic: true)).frame(maxWidth: .infinity, alignment: .trailing)
        }
        .frame(height: 92)
    }
}

struct RoundButton: View {
    let symbol: String
    let label: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .regular))
                .frame(width: 42, height: 42)
                .overlay(Circle().stroke(Papel.ink, lineWidth: 1.25))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// Vermilion, with the teal ring printed slightly off register. Tap to send what was heard.
struct MicButton: View {
    @Environment(Engine.self) private var engine
    var size: CGFloat = 74

    var body: some View {
        let listening = engine.mic == .listening
        Button { engine.micTapped() } label: {
            ZStack {
                if listening {
                    TimelineView(.animation(minimumInterval: 1 / 30)) { _ in
                        let level = CGFloat(min(1, engine.recorder.level * 10))
                        ZStack {
                            Circle().fill(Papel.verm.opacity(0.07)).frame(width: size + 50 + level * 26, height: size + 50 + level * 26)
                            Circle().fill(Papel.verm.opacity(0.14)).frame(width: size + 24 + level * 16, height: size + 24 + level * 16)
                        }
                    }
                }
                Circle().stroke(Papel.teal, lineWidth: 1.5).frame(width: size + 10, height: size + 10).offset(x: 3, y: 2)
                Circle().fill(Papel.verm).frame(width: size, height: size)
                if engine.mic == .busy {
                    BusyDots()
                } else {
                    Image(systemName: listening && engine.liveSettled ? "checkmark" : "mic.fill")
                        .font(.system(size: 27, weight: .medium))
                        .foregroundStyle(Papel.paper)
                }
            }
            .frame(width: size + 12, height: size + 12)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!listening)
        .opacity(engine.mic == .hidden ? 0.3 : 1)
        .keyboardShortcut(.space, modifiers: [])
        .accessibilityLabel(listening ? "Send" : "Microphone")
        .animation(.easeOut(duration: 0.15), value: engine.mic == .hidden)
    }
}

private struct BusyDots: View {
    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.25)) { context in
            let step = Int(context.date.timeIntervalSinceReferenceDate * 4) % 3
            HStack(spacing: 6) {
                ForEach(0..<3, id: \.self) { i in
                    Circle().fill(Papel.paper.opacity(i == step ? 1 : 0.45)).frame(width: 7, height: 7)
                }
            }
        }
    }
}

/// Lays children out left to right, wrapping onto new lines.
struct FlowRow: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(width: proposal.width ?? .infinity, subviews: subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (i, p) in arrange(width: bounds.width, subviews: subviews).points.enumerated() {
            subviews[i].place(at: CGPoint(x: bounds.minX + p.x, y: bounds.minY + p.y), proposal: .unspecified)
        }
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> (size: CGSize, points: [CGPoint]) {
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        var points: [CGPoint] = []
        for s in subviews {
            let size = s.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width {
                x = 0
                y += row + spacing
                row = 0
            }
            points.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            row = max(row, size.height)
            widest = max(widest, x - spacing)
        }
        return (CGSize(width: widest, height: y + row), points)
    }
}
