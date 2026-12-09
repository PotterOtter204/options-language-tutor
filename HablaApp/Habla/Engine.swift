import Foundation
import Observation
import QuartzCore

// MARK: - what is on the page

/// One entry in the feed, as the server planned it.
final class Activity: Identifiable {
    let id = UUID()
    let type: String  // intro · translate · listen · reply · roleplay
    let item: JSON
    let chunkIDs: [String]
    let cue: JSON
    let mode: String
    /// An intro card for a frame: the frame filled with a phrase the learner already knows.
    let phrase: String?
    let english: String?
    /// Familiar words the frame also takes (a one-line mention, no card of their own).
    let also: [String]
    /// An intro card for a phrase the learner only ever hears: read it and hear it, never say it.
    let listenOnly: Bool
    /// The missed phrase on its own, straight after a miss.
    let isRepair: Bool
    /// A scripted exchange (`mini_roleplay`): title, brief, goal summary, turns and closing line.
    let miniRoleplay: JSON
    /// A conversation to listen to, then questions about it (`comprehension`).
    let conversation: JSON
    /// The mission card an open roleplay plays, if any.
    let mission: JSON
    /// A 2–3 turn slice of the roleplay (`micro_exchange`), entered mid-scene.
    let microExchange: JSON
    /// The lesson this activity belongs to (lesson scenes only).
    let lessonId: String?
    /// The activity that completes its lesson.
    let isCapstone: Bool
    /// A scripted exchange played as ordinary practice: no invitation before it, no card after.
    let isPractice: Bool
    /// The entry's listening load and the learner's listening budget, as the feed planned it (for a
    /// coupled entry, its heard line); they set the listening conditions.
    let load: Double?
    let budget: Double?
    /// The entry exactly as it was served (with the planner's reasons, when it sends them): what
    /// session replay stores.
    let raw: JSON
    var tries = 0

    init(_ j: JSON) {
        raw = j
        load = j["load_c"].double ?? j["load"].double
        budget = j["budget_c"].double ?? j["budget"].double
        type = j["type"].string ?? ""
        item = j["item"]
        chunkIDs = j["chunk_ids"].strings
        cue = j["cue"]
        mode = j["mode"].string ?? "mini"
        phrase = j["phrase"].string
        english = j["english"].string
        also = j["also"].strings
        listenOnly = j["listen_only"].bool ?? false
        isRepair = j["aid"].string == "repair"
        miniRoleplay = j["mini_roleplay"]
        conversation = j["conversation"]
        mission = j["mission"]
        microExchange = j["micro_exchange"]
        lessonId = j["lesson_id"].string
        isCapstone = j["is_capstone"].bool ?? false
        isPractice = j["practice"].bool ?? false
    }

    /// A whole scene rather than a single entry: never re-queued as a missed card.
    var isScene: Bool { ["roleplay", "mini_roleplay", "comprehension", "micro_exchange"].contains(type) }

    /// Rung 2: the character says something unpredictable and the learner answers it from their
    /// plan (`state_reply`, `stance_react`, `answer_and_steer`).
    static let coupledTypes: Set<String> = ["state_reply", "stance_react", "answer_and_steer"]

    func same(as other: Activity) -> Bool {
        guard type == other.type else { return false }
        if item.exists && other.item.exists { return item["id"].string == other.item["id"].string }
        return type == "intro" && chunkIDs.first == other.chunkIDs.first
    }
}

enum Stamp { case right, almost, missed }

/// One terse tag on the learner's pocket state card: "☕ Cappuccino", "Backup: cheese empanada".
struct StateTag: Identifiable, Equatable {
    let id: String
    let slot: String
    let label: String
    let icon: String?
    /// The tag flipped since the last beat (a pivot's second beat): printed in vermilion.
    var changed: Bool
}

/// What the learner wants, thinks and still means to do, as tags rather than an English sentence
/// to translate (CONTRACT §1). Shared by assemble, pivot, Rung 2 replies, micro-exchanges and missions.
struct StateCard: Equatable {
    var title: String
    var facts: [StateTag]
    var stances: [StateTag]
    var agenda: [StateTag]
    var changedSlots: Set<String>

    var isEmpty: Bool { facts.isEmpty && stances.isEmpty && agenda.isEmpty }
    /// Every tag's label, for timing how long the card takes to read.
    var allLabels: String { (facts + stances + agenda).map(\.label).joined(separator: " ") }

    /// nil for a missing card, or one with nothing in it. `changed` adds slots to highlight on top of
    /// the card's own `changed_slots`.
    init?(_ j: JSON, changed: [String] = []) {
        guard case .obj = j else { return nil }
        let slots = Set(j["changed_slots"].strings + changed)
        func tags(_ bucket: String) -> [StateTag] {
            j[bucket].array.enumerated().compactMap { i, t in
                let label = t["label"].string ?? ""
                guard !label.isEmpty else { return nil }
                let slot = t["slot"].string ?? ""
                let icon = t["icon"].string.flatMap { $0.isEmpty ? nil : $0 }
                return StateTag(id: "\(bucket):\(slot):\(i)", slot: slot, label: label, icon: icon,
                                changed: !slot.isEmpty && slots.contains(slot))
            }
        }
        title = j["title"].string ?? ""
        facts = tags("facts")
        stances = tags("stances")
        agenda = tags("agenda")
        changedSlots = slots
        if isEmpty { return nil }
    }
}

struct IntroCard {
    enum Status { case hearing, saying, right, again }
    var phrase: String
    var english: String
    var note: String
    var status: Status = .hearing
    /// A phrase to recognise, not to say: the card plays it and moves on.
    var listenOnly = false
}

struct DrillCard {
    var type: String  // translate · listen · reply · hear_check · assemble · pivot · Rung 2 types
    var prompt: String
    /// The entry's kind as its label reads ("Reply · in Spanish", "Switch · 2 of 2"); nil: the default.
    var header: String?
    /// The learner's plan, in place of an English sentence to translate.
    var stateCard: StateCard?
    /// What to do with the plan, in a sentence, printed over it ("Marta asks you something.
    /// Answer from your plan."). Never the English of the answer on a Rung 2 entry.
    var instruction = ""
    /// Rung 2: the character's line, kept off the page until the answer (or a comprehension miss).
    var cueEs: String?
    var cueEn: String?
    var coupled = false
    /// An English nudge shown with the first hint (Rung 2).
    var hintLead = ""
    /// The character's line was understood though the Spanish went wrong.
    var understood = false
    /// The character's line was misunderstood (a comprehension miss).
    var misheard = false
    var stamp: Stamp?
    var title: String?
    var said = ""
    /// The line this entry was about: the model answer, or what the character said.
    var answer: String?
    var gloss: String?
    /// Two levels of help, each giving away more than the last.
    var hints: [String] = []
    /// Who says the line when it isn't the scene's character (a customer in a hear check).
    var speaker: String?
    /// The listening conditions, when the line is heard in more than a quiet room ("Busy café · quicker").
    var conditions: String?
    var onStage: Bool { !["translate", "assemble", "pivot"].contains(type) }
}

struct Goal: Identifiable {
    let id: String
    let label: String
    let done: Bool
}

struct HintLine: Identifiable {
    enum Kind { case line, gloss, tip }
    let id = UUID()
    let kind: Kind
    let text: String
}

struct RoleCard {
    var goals: [Goal] = []
    var hint: [HintLine] = []
    var rung = 0
    /// The mission being played, shown above the goals (empty for an ordinary conversation).
    var missionTitle = ""
    var missionBrief = ""
    /// "Mission" or "Micro-exchange", printed before the title.
    var missionKind = "Mission"
    /// The learner's plan for this conversation (Rungs 3 and 4).
    var stateCard: StateCard?
}

/// The invitation before a conversation, a mission, a mini-roleplay or a listening conversation.
struct OfferCard {
    var kindLabel: String
    var title: String
    var brief: String = ""
    var goals: [String] = []
    var primaryLabel: String = "Start"
    var secondaryLabel: String = "Not now"
    /// The learner's plan for a micro-exchange or mission.
    var stateCard: StateCard?
}

/// One turn of a scripted exchange with the character.
struct MiniRoleplayCard {
    var title: String
    var turnIndex: Int
    var turnTotal: Int
    var goals: [Goal]
    var npcEs: String
    var npcEn: String
    /// The character's line stays unprinted until the first hint or the answer.
    var showNpcText = false
    var promptEn: String
    /// The nudge in English, shown with the first hint.
    var hintEn: String = ""
    /// Two levels of help: the shape of the answer, then the answer.
    var hints: [String] = []
    var stamp: Stamp?
    var said = ""
    var answer: String?
    /// A line about the result: "Try again", "Didn't catch that".
    var note: String?
    /// Earlier misses on this turn (the learner may skip after one).
    var attempt = 0
    /// The character's closing line, once every turn is done.
    var closing: String?
    var closingEn: String?
}

struct DialogueLine: Identifiable {
    let id: Int
    let speaker: String
    let role: String
    let textEs: String
    let englishGloss: String
    var isNPC: Bool { role == "npc" }
}

/// A conversation to listen to, then questions about it answered in English.
struct ComprehensionCard {
    enum Phase { case listening, question, done }
    var phase: Phase = .listening
    var title: String
    var setting: String
    var lines: [DialogueLine]
    /// The listening conditions it is heard in, when more than a quiet room ("Busy café · quicker").
    var conditions: String?
    var activeLineIndex: Int?
    var showTranscript = false
    var playbackDone = false
    // question phase
    var questionIndex = 0
    var questionTotal = 0
    var questionPrompt = ""
    var evidenceLine: Int?
    var hints: [String] = []
    var stamp: Stamp?
    var said = ""
    var answer: String?
    var evidenceGloss: String?
    var note: String?
    // done
    var correct = 0

    var evidence: DialogueLine? { evidenceLine.flatMap { i in lines.indices.contains(i) ? lines[i] : nil } }
}

/// A lesson just completed (or the whole unit).
struct LessonDoneCard {
    var number: Int
    var title: String
    var nextTitle: String?
    var unitDone: Bool
    var primaryLabel: String
    var secondaryLabel: String
}

/// A lesson on the scene's roadmap.
struct LessonInfo: Identifiable, Equatable {
    let id: String
    let number: Int
    let title: String
    let summary: String
    /// completed · current · locked
    let status: String
    let chunksKnown: Int
    let chunksSettled: Int
    let chunksTotal: Int
    let comprehensionDone: Bool
    let capstoneDone: Bool

    init(_ j: JSON) {
        id = j["id"].string ?? ""
        number = j["number"].int ?? 0
        title = j["title"].string ?? ""
        summary = j["summary"].string ?? ""
        status = j["status"].string ?? "locked"
        chunksKnown = j["chunks_known"].int ?? 0
        chunksSettled = j["chunks_settled"].int ?? 0
        chunksTotal = j["chunks_total"].int ?? 0
        comprehensionDone = j["comprehension_done"].bool ?? false
        capstoneDone = j["capstone_done"].bool ?? false
    }

    var isCompleted: Bool { status == "completed" }
    var isCurrent: Bool { status == "current" }

    /// The lessons the learner may open: every one completed, the one being worked on, and the
    /// first not yet completed (which shows as locked while an earlier lesson is being revisited).
    static func openIDs(_ lessons: [LessonInfo]) -> Set<String> {
        var ids = Set(lessons.filter { $0.status != "locked" }.map(\.id))
        if let frontier = lessons.first(where: { !$0.isCompleted }) { ids.insert(frontier.id) }
        return ids
    }
}

/// The lesson the feed is working on.
struct ActiveLesson: Equatable {
    let id: String
    let number: Int
    let title: String
    let summary: String
    let totalLessons: Int
    let chunksSettled: Int
    let chunksTotal: Int
    let allDone: Bool

    init?(_ j: JSON) {
        guard let id = j["id"].string else { return nil }
        self.id = id
        number = j["number"].int ?? 0
        title = j["title"].string ?? ""
        summary = j["summary"].string ?? ""
        totalLessons = j["total_lessons"].int ?? 0
        chunksSettled = j["chunks_settled"].int ?? 0
        chunksTotal = j["chunks_total"].int ?? 0
        allDone = j["all_done"].bool ?? false
    }
}

/// A phrase a conversation needed, queued for practice after the learner gave up on it.
struct NeededPhrase: Identifiable {
    let id: String
    let es: String
    let en: String
    /// Never introduced: it gets its intro card first.
    let isNew: Bool
}

enum Card {
    case loading
    case failed(String)
    case intro(IntroCard)
    case drill(DrillCard)
    case offer(OfferCard)
    case role(RoleCard)
    case miniRoleplay(MiniRoleplayCard)
    case comprehension(ComprehensionCard)
    case lessonDone(LessonDoneCard)
    case roleDone(title: String, phrases: [String])
    /// The learner gave up on a conversation: what it needed, now queued in the feed.
    case practiseFirst([NeededPhrase])
    /// The end of a test lesson: every question type picked has been shown.
    case testDone
    case fin
}

/// A question type the test lesson can show on its own.
struct TestKind: Identifiable, Hashable {
    let key: String
    let label: String
    let note: String
    var id: String { key }
}

enum Mic { case hidden, busy, listening }
enum Screen { case home, feed, almanac, settings }

struct SceneInfo: Identifiable {
    let key: String
    let title: String
    let passed: Int
    let total: Int
    let knownPhrases: Int
    let totalPhrases: Int
    let due: Int
    let goals: [String]
    /// The lesson roadmap ([] for a scene without lessons).
    var lessons: [LessonInfo] = []
    var activeLesson: ActiveLesson?
    var id: String { key }
    var name: String { Cast.sceneName(key, fallback: title) }
}

/// Who plays each scene. The stage has three characters so far; scenes without their own borrow one.
enum Cast {
    static func character(_ scene: String) -> (key: String, name: String) {
        switch scene {
        case "cafe": return ("marta", "Marta")
        case "restaurant": return ("carmen", "Carmen")
        default: return ("julio", "Julio")
        }
    }

    /// Each character's own recorded voice, so whoever is on the plate is the one heard. The same table
    /// is in scene_gen/render_voice.py (CAST_VOICES), which renders every line in its speaker's voice.
    static let voices = ["marta": "Aoede", "carmen": "Kore", "julio": "Puck"]
    static func voice(_ key: String) -> String { voices[key] ?? VoiceBank.defaultVoice }
    static func isCast(_ key: String) -> Bool { voices[key] != nil }
    /// The character a recorded voice belongs to (content written before lines named their speaker).
    static func character(forVoice voice: String) -> String? { voices.first { $0.value == voice }?.key }

    /// Who plays the customer in a listening conversation: the one the conversation names (picked to
    /// match how its questions speak of the customer, "he" or "she"), else a cast member other than the host.
    static func guest(_ scene: String, conversation: JSON = .null) -> String {
        let host = character(scene).key
        if let named = conversation["guest"].string, isCast(named), named != host { return named }
        return host == "julio" ? "carmen" : "julio"
    }

    /// The room a scene is set in, for the listening conditions' label.
    static func place(_ scene: String) -> String {
        ["cafe": "café", "restaurant": "restaurant", "market": "market", "hotel": "lobby"][scene] ?? "room"
    }

    static func sceneName(_ key: String, fallback: String) -> String {
        ["cafe": "Café", "restaurant": "Restaurant", "market": "Market", "hotel": "Hotel", "directions": "Directions"][key]
            ?? fallback.components(separatedBy: " ").prefix(2).joined(separator: " ")
    }
}

/// The conditions a line is heard in: how fast it is spoken and how much of the room is heard under it.
/// A second difficulty lever after the content itself. Pacing picks each entry so its load sits just under
/// the learner's budget for that skill; the room left over is taken up here, so a line well within reach
/// is heard quicker and in a busier room, while a stretch is heard slowly in a quiet one. A repair, a card
/// coming back after a miss, and every replay are always clear. Challenge (Settings) shifts it a step;
/// "Clear audio" turns it off.
struct Listening: Equatable {
    /// 0 clear and a little slow · 1 the room in the background · 2 a busy room, quicker · 3 a rush, fast
    let level: Int

    static let clear = Listening(level: 0)
    private static let rates: [Float] = [0.92, 1.0, 1.07, 1.14]
    /// The room's volume under the voice (the voice plays at 1).
    private static let volumes: [Float] = [0, 0.14, 0.26, 0.4]

    var rate: Float { Self.rates[level] }
    var noise: Float { Self.volumes[level] }

    func label(place: String) -> String? {
        switch level {
        case 1: return "Sounds of the \(place)"
        case 2: return "Busy \(place) · quicker"
        case 3: return "Rush hour · fast"
        default: return nil
        }
    }

    /// For an entry of `load` against the learner's `budget` (both from the feed).
    static func forEntry(load: Double?, budget: Double?, settings: JSON, fresh: Bool) -> Listening {
        if fresh || settings["listening"].string == "clear" { return .clear }
        guard let load, let budget, load > 0, budget > 0 else { return Listening(level: 1).shifted(settings) }
        let r = load / budget
        return Listening(level: r >= 0.85 ? 0 : r >= 0.65 ? 1 : r >= 0.45 ? 2 : 3).shifted(settings)
    }

    /// For a whole conversation, which has no load of its own: by the learner's listening budget.
    static func forConversation(settings: JSON) -> Listening {
        if settings["listening"].string == "clear" { return .clear }
        let b = settings["budget_c"].double ?? Pacing.defaultBudget
        return Listening(level: b < 5 ? 0 : b < 7.5 ? 1 : b < 10 ? 2 : 3).shifted(settings)
    }

    private func shifted(_ settings: JSON) -> Listening {
        let s = ["gentle": -1, "stretch": 1][settings["challenge"].string ?? ""] ?? 0
        return Listening(level: max(0, min(3, level + s)))
    }
}

private struct Turn {
    var text = ""
    var onsetMs: Int?
    var asr: JSON = .null
    var error = false
    /// The learner skipped this turn of a scripted exchange.
    var skipped = false
}

/// What `wait()` returns when the learner skips a turn rather than answering it.
private let skipChoice = 9

// MARK: - the engine

/// Runs the feed: one activity after another, each answered by speaking. A port of the web
/// client's flow (app/static/app.js); the server decides what comes next and how it is graded.
@MainActor
@Observable
final class Engine {
    // connection and content
    var connecting = true
    var connectionError: String?
    var status: JSON = .null
    var settings: JSON = .null
    var scenes: [SceneInfo] = []
    var lesson: JSON = .null
    var sceneKey = "cafe"
    var screen: Screen = .home
    /// A scene has been opened this session, so there is a feed to go back to.
    var entered = false
    /// The session replay page is open (Mac only; see ReplayViews.swift).
    var replayOpen = false

    // lessons (scenes that have them)
    /// The lesson the learner picked; nil follows the roadmap (the first lesson not completed).
    var selectedLessonId: String?
    var lessons: [LessonInfo] = []
    var activeLesson: ActiveLesson?

    // the page
    var card: Card = .loading
    var number = 0
    var queue: [Activity] = []
    var stageVisible = false
    var caption = ""  // the character's last line, shown under the plate on a wide window
    /// Who is speaking when two characters share the plate (a listening conversation); else nil.
    var speakerName: String?

    // the test lesson
    /// A test lesson is showing: question types picked on the home page, played against a scratch
    /// copy of the learner's progress, so nothing in it is recorded.
    var previewing = false
    var testKinds: [TestKind] = []
    /// The scene the test lesson draws on: the first with a full unit.
    var testScene = ""
    /// The last thing open was a test lesson (the home page then opens at its list).
    @ObservationIgnored private(set) var backFromTest = false

    // the microphone
    var mic: Mic = .hidden
    var liveText = ""
    var liveSettled = false
    var canReplay = false
    /// 0 none · 1 a nudge (counts at half weight) · 2 the answer (does not count)
    var hintLevel = 0

    @ObservationIgnored let recorder = Recorder()
    @ObservationIgnored private let speaker = Speaker()
    @ObservationIgnored private let ambience = Ambience()
    @ObservationIgnored private let stage = Stage.shared
    @ObservationIgnored private var flow: Task<Void, Never>?
    @ObservationIgnored private var live: Task<Void, Never>?
    @ObservationIgnored private var side: Task<Void, Never>?
    @ObservationIgnored private var pending: CheckedContinuation<Int, Never>?
    @ObservationIgnored private var settled: (stamp: CFTimeInterval, epoch: Int, asr: JSON)?
    @ObservationIgnored private var replay: (() async -> Void)?
    /// The learner asked to hear the line again during this turn (a Rung 2 cue understood only on
    /// the replay is not credited as comprehension).
    @ObservationIgnored private var replayUsed = false
    @ObservationIgnored private var batch = 0
    @ObservationIgnored private var recent: [String] = []
    @ObservationIgnored private var carry: [Activity] = []
    @ObservationIgnored private var roleNPC: JSON = .null
    @ObservationIgnored private var roleTip: JSON = .null
    /// The conversation under way, for giving up on it: nil once it has ended.
    @ObservationIgnored private var roleLive: (session: String?, mode: String, stuck: [String])?
    /// After giving up, the scene's conversation waits until the phrases it needed have had their
    /// practice (or a few batches have gone by).
    @ObservationIgnored private var offerHold: (scene: String, chunks: Set<String>, batches: Int)?
    /// A lesson was just completed and the learner moved on: the next batch is planned afresh.
    @ObservationIgnored private var restartBatches = false
    @ObservationIgnored private var previewTypes: [String] = []
    /// What the test lesson took over, put back when it ends.
    @ObservationIgnored private var beforePreview: (scene: String, number: Int)?

    var cast: (key: String, name: String) { Cast.character(sceneKey) }
    var sceneName: String { Cast.sceneName(sceneKey, fallback: lesson["title"].string ?? "") }
    /// What the feed is called at the top of the page: the scene and lesson, or the test lesson.
    var feedTitle: String {
        previewing ? "Test lesson" : sceneName + (lessonBadge.isEmpty ? "" : " · " + lessonBadge)
    }
    var dueCount: Int { lesson["due_total"].int ?? 0 }
    var showsDock: Bool {
        switch card {
        case .intro, .drill, .role, .miniRoleplay: return true
        case .comprehension(let c): return c.phase == .question
        default: return false
        }
    }

    /// "Lesson 2/5", "Review" once the unit is done, "" for a scene without lessons.
    var lessonBadge: String {
        guard !lessons.isEmpty, let a = activeLesson else { return "" }
        return a.allDone ? "Review" : "Lesson \(a.number)/\(a.totalLessons)"
    }

    /// The help the current entry offers (a nudge, then the answer).
    var currentHints: [String] {
        switch card {
        case .drill(let d): return d.hints
        case .miniRoleplay(let m): return m.answer == nil ? m.hints : []
        case .comprehension(let c): return c.phase == .question && c.answer == nil ? c.hints : []
        default: return []
        }
    }

    func lessonOpen(_ l: LessonInfo, in list: [LessonInfo]) -> Bool { LessonInfo.openIDs(list).contains(l.id) }

    // MARK: start-up and navigation

    func boot() async {
        connecting = true
        connectionError = nil
        stopTurn()
        endPreview()
        do {
            status = try await API.get("/api/status", timeout: 8)
            settings = status["settings"]
            try await loadScenes()
            connecting = false
            number = status["reviews_today"].int ?? 0
            let wanted = settings["scene"].string ?? "cafe"
            sceneKey = scenes.contains { $0.key == wanted } ? wanted : (scenes.first?.key ?? "cafe")
            stopTurn()
            entered = false
            screen = .home
            #if DEBUG
            let env = ProcessInfo.processInfo.environment
            if let key = env["HABLA_SCENE"] { enter(key) }
            // HABLA_REPLAY=1 opens the session replay page at launch; =N opens it after N seconds
            // (after a test lesson has been recorded, say)
            if let v = env["HABLA_REPLAY"] {
                let wait = Double(v).flatMap { $0 > 1 ? $0 : nil } ?? 0
                Task { [self] in
                    try? await Task.sleep(for: .seconds(wait))
                    if wait > 0 { show(.home) }
                    replayOpen = true
                }
            }
            if let types = env["HABLA_TEST"] { startTest(types.split(separator: ",").map(String.init)) }
            if env["HABLA_TALK"] != nil {
                enter(sceneKey)
                try await refreshLesson()
                startConversation()
            }
            #endif
        } catch {
            connecting = false
            connectionError = error.localizedDescription
        }
    }

    func loadScenes() async throws {
        scenes = try await API.get("/api/scenes").array.map {
            SceneInfo(
                key: $0["key"].string ?? "", title: $0["title"].string ?? "",
                passed: $0["items_passed"].int ?? 0, total: $0["items_total"].int ?? 0,
                knownPhrases: $0["practised_chunks"].int ?? 0, totalPhrases: $0["total_chunks"].int ?? 0,
                due: $0["due_count"].int ?? 0, goals: $0["goals"].strings,
                lessons: $0["lessons"].array.map(LessonInfo.init), activeLesson: ActiveLesson($0["active_lesson"]))
        }
        testScene = (scenes.first { !$0.lessons.isEmpty } ?? scenes.first)?.key ?? ""
        let kinds = (try? await API.get("/api/preview", ["scene": testScene]))?["available"].array ?? []
        testKinds = kinds.compactMap { k in
            k["key"].string.map { TestKind(key: $0, label: k["label"].string ?? $0, note: k["note"].string ?? "") }
        }
    }

    /// Open a scene and start its feed: on the lesson asked for, else where the roadmap has got to.
    func enter(_ key: String, lesson lessonId: String? = nil) {
        stopTurn()
        endPreview()
        let known = key == sceneKey && !lessons.isEmpty ? lessons : (scenes.first { $0.key == key }?.lessons ?? [])
        // Asking for the lesson the roadmap is on anyway is following the roadmap
        let frontier = known.first { !$0.isCompleted }?.id
        selectedLessonId = lessonId == frontier ? nil : lessonId
        if key != sceneKey || lessons.isEmpty {
            let info = scenes.first { $0.key == key }
            lessons = info?.lessons ?? []
            activeLesson = info?.activeLesson
        }
        if let lessonId, let l = known.first(where: { $0.id == lessonId }), let a = activeLesson {
            // The badge follows the choice at once, before the lesson has loaded
            activeLesson = ActiveLesson(.obj([
                "id": .str(l.id), "number": .num(Double(l.number)), "title": .str(l.title), "summary": .str(l.summary),
                "total_lessons": .num(Double(a.totalLessons)), "chunks_settled": .num(Double(l.chunksSettled)),
                "chunks_total": .num(Double(l.chunksTotal)), "all_done": .bool(false),
            ]))
        }
        sceneKey = key
        screen = .feed
        entered = true
        stage.setCharacter(cast.key)
        caption = ""
        batch = 0
        recent = []
        carry = []
        queue = []
        launch { [self] in
            card = .loading
            _ = try? await API.post("/api/settings", ["scene": key], timeout: 15)
            _ = try? await API.post("/api/replay/start", ["scene": key, "lesson": selectedLessonId, "kind": "feed"])
            try await refreshLesson()
            try check()
            try await runFeed()
        }
    }

    /// Open the session replay page (Mac): practice stops, as for any page that is not the feed.
    func openReplay() {
        if screen == .feed { show(entered && !previewing ? .settings : .home) }
        replayOpen = true
    }

    func show(_ target: Screen) {
        guard target != screen else { return }
        if target == .feed {
            screen = .feed
            launch { [self] in
                card = .loading
                try await refreshLesson()
                try check()
                try await runFeed()
            }
        } else {
            stopTurn()
            recorder.release()
            card = .loading
            screen = target
            // Leaving a test lesson ends it: the pages are the learner's real progress again
            let wasTest = previewing
            endPreview()
            Task {
                try? await loadScenes()
                if wasTest { try? await refreshLesson() }
            }
        }
    }

    // MARK: the test lesson

    /// Show one entry of each of `types` (see `testKinds`), in that order, without it counting.
    func startTest(_ types: [String]) {
        guard !types.isEmpty, !testScene.isEmpty else { return }
        stopTurn()
        if !previewing {
            beforePreview = (sceneKey, number)
            API.beginPreview()
            previewing = true
        }
        previewTypes = types
        sceneKey = testScene
        selectedLessonId = nil
        lessons = []
        activeLesson = nil
        screen = .feed
        entered = true
        stage.setCharacter(cast.key)
        caption = ""
        number = 0
        queue = []
        carry = []
        recent = []
        launch { [self] in
            card = .loading
            _ = try? await API.post("/api/replay/start", ["scene": sceneKey, "kind": "test", "types": types])
            try await refreshLesson()
            try check()
            try await runTest()
        }
    }

    private func endPreview() {
        guard previewing else {
            backFromTest = false
            return
        }
        backFromTest = true
        previewing = false
        API.endPreview()
        previewTypes = []
        queue = []
        if let before = beforePreview {
            sceneKey = before.scene
            number = before.number
        }
        beforePreview = nil
        // There is no feed to go back to: the next way in is the home page
        entered = false
        let info = scenes.first { $0.key == sceneKey }
        lessons = info?.lessons ?? []
        activeLesson = info?.activeLesson
    }

    /// The entries of a test lesson, then its last card; "Again" there draws a fresh set.
    private func runTest(continuing: Bool = false) async throws {
        var fresh = !continuing
        while true {
            if fresh {
                let res = try await API.get("/api/preview", ["scene": sceneKey, "types": previewTypes.joined(separator: ",")])
                try check()
                queue = res["activities"].array.map(Activity.init)
                if queue.isEmpty { throw APIError(message: "There is nothing to show for those question types.") }
                number = 0
            }
            fresh = true
            while !queue.isEmpty {
                let act = queue.removeFirst()
                number += 1
                // A missed entry does not come back: each type is shown once
                _ = try await run(act)
                try check()
            }
            showStage(false)
            mic = .hidden
            card = .testDone
            if try await wait() == 2 {
                show(.home)
                return
            }
        }
    }

    /// Where a flow goes once a conversation is left part-way: on with the feed, or with the test lesson.
    private func resumeFeed() async throws {
        if previewing { try await runTest(continuing: true) } else { try await runFeed() }
    }

    /// Leave the almanac or settings: back to the feed if one is open, else home.
    func done() { show(entered ? .feed : .home) }

    /// Switch the feed to another lesson of this scene (nil: back to where the roadmap has got to).
    func selectLesson(_ lessonId: String?) {
        let frontier = lessons.first { !$0.isCompleted }?.id
        let wanted = lessonId == frontier ? nil : lessonId
        // Already on it: nothing to restart
        if screen == .feed, entered, wanted == selectedLessonId { return }
        enter(sceneKey, lesson: lessonId)
    }

    /// The help ladder on a drill, a mini-roleplay turn or a comprehension question.
    func hintTapped() {
        guard mic == .listening, hintLevel < 2, !currentHints.isEmpty else { return }
        hintLevel += 1
        switch card {
        case .drill(let d):
            if d.type == "listen" || d.type == "hear_check", let line = d.hints.first { caption = line }
        case .miniRoleplay(var m):
            // The first hint prints what the character said
            m.showNpcText = true
            card = .miniRoleplay(m)
            caption = m.npcEs
        default: break
        }
    }

    func miniRoleplayHintTapped() { hintTapped() }

    /// Print the conversation being listened to, or hide it again.
    func toggleTranscript() {
        guard case .comprehension(var c) = card else { return }
        c.showTranscript.toggle()
        card = .comprehension(c)
    }

    /// Hear the whole conversation again (once it has finished playing).
    func replayDialogueTapped() {
        guard case .comprehension(let c) = card, c.phase == .listening, c.playbackDone else { return }
        resolve(2)
    }

    /// Move on from a mini-roleplay turn the learner cannot get.
    func skipTurnTapped() {
        guard case .miniRoleplay = card, mic == .listening else { return }
        resolve(skipChoice)
    }

    /// Leave a mini-roleplay part-way: back to the feed, the exchange not marked done.
    func leaveTapped() {
        guard case .miniRoleplay = card else { return }
        launch { [self] in
            if !previewing {
                queue = []
                batch += 1
            }
            try await resumeFeed()
        }
    }

    func startConversation() {
        stopTurn()
        endPreview()
        screen = .feed
        entered = true
        let done = lesson["stage_completions"][sceneKey + ":mini"].bool ?? false
        launch { [self] in
            try await runRoleplay(mode: done ? "full" : "mini")
            try await runFeed()
        }
    }

    func saveSettings(_ patch: [String: Any]) async {
        if let s = try? await API.post("/api/settings", patch, timeout: 60) { settings = s }
        if let s = try? await API.get("/api/status") { status = s }
    }

    func resetProgress() async {
        _ = try? await API.post("/api/progress/reset", [:])
        try? await loadScenes()
        number = 0
    }

    // MARK: controls the views call

    func micTapped() { resolve(0) }
    func choose(_ option: Int) { resolve(option) }

    func resetTapped() {
        guard mic == .listening else { return }
        recorder.rearm()
        settled = nil
        liveText = ""
        liveSettled = false
    }

    func replayTapped() {
        guard mic == .listening, let replay, side == nil else { return }
        replayUsed = true
        side = Task { [self] in
            recorder.pause()
            await replay()
            recorder.resume()
            side = nil
        }
    }

    /// The help ladder in a conversation: each rung gives away a little more.
    func ladderTapped(_ i: Int) {
        guard case .role(var r) = card, i <= r.rung, mic == .listening else { return }
        if i == r.rung { r.rung = i + 1 }
        let line = roleNPC["text_es"].string ?? ""
        let tip = roleTip
        var audio: (() async -> Void)?
        switch i {
        case 0: audio = { [self] in await say(line, rate: 0.8) }
        case 1: r.hint = [HintLine(kind: .line, text: line)]
        case 2:
            r.hint = [HintLine(kind: .line, text: line), HintLine(kind: .gloss, text: roleNPC["english_gloss"].string ?? "")]
            if let t = tip["english_gloss"].string { r.hint.append(HintLine(kind: .tip, text: "You could say: “\(t)”")) }
        default:
            guard let t = tip["text_es"].string else { break }
            r.hint = [HintLine(kind: .line, text: t), HintLine(kind: .gloss, text: tip["english_gloss"].string ?? "")]
            audio = { [self] in await say(t, rate: 0.9, lips: false) }
        }
        card = .role(r)
        if let audio, side == nil {
            side = Task { [self] in
                recorder.pause()
                await audio()
                recorder.resume()
                side = nil
            }
        }
    }

    /// Give up on the conversation and practise what it needs first. Works at any point of a turn:
    /// `launch` stops the voice, the microphone and any request under way before the new flow starts.
    func giveUpTapped() {
        guard case .role = card, let live = roleLive else { return }
        roleLive = nil
        launch { [self] in
            try await practiseFirst(session: live.session, mode: live.mode, stuck: live.stuck)
            try await resumeFeed()
        }
    }

    // MARK: flow plumbing

    private func launch(_ op: @escaping () async throws -> Void) {
        stopTurn()
        flow = Task { [self] in
            do {
                try await op()
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled else { return }
                mic = .hidden
                card = .failed(error.localizedDescription)
            }
        }
    }

    private func stopTurn() {
        flow?.cancel()
        flow = nil
        live?.cancel()
        live = nil
        side?.cancel()
        side = nil
        resolve(-1)
        recorder.cancel()
        speaker.stop()
        ambience.stopNow()
        stage.stopSpeech()
        stage.endDuo()
        stage.set("idle")
        speakerName = nil
        mic = .hidden
        liveText = ""
        liveSettled = false
        canReplay = false
        hintLevel = 0
        replay = nil
    }

    private func check() throws {
        if Task.isCancelled { throw CancellationError() }
    }

    private func pause(_ seconds: Double) async throws {
        try await Task.sleep(for: .seconds(seconds))
    }

    private func resolve(_ value: Int) {
        pending?.resume(returning: value)
        pending = nil
    }

    /// Wait for the learner: the mic (0) or one of the page's choices. -1 when the flow is cancelled.
    private func wait() async throws -> Int {
        #if DEBUG
        // Screenshot hook: HABLA_CHOOSE=1 takes that choice on every card that waits for one, after a moment
        if let pick = ProcessInfo.processInfo.environment["HABLA_CHOOSE"].flatMap({ Int($0) }) {
            try await pause(2.5)
            return pick
        }
        #endif
        let v = await withTaskCancellationHandler {
            await withCheckedContinuation { (c: CheckedContinuation<Int, Never>) in
                if Task.isCancelled { c.resume(returning: -1) } else { pending = c }
            }
        } onCancel: {
            Task { @MainActor in self.resolve(-1) }
        }
        try check()
        return v
    }

    private func refreshLesson() async throws {
        var query = ["scene": sceneKey]
        if let selectedLessonId { query["lesson"] = selectedLessonId }
        let params = query
        async let l = API.get("/api/lesson", params)
        async let s = API.get("/api/status")
        lesson = try await l
        status = try await s
        settings = status["settings"]
        applyLessons(lesson)
    }

    /// The roadmap and active lesson from a lesson or feed payload.
    private func applyLessons(_ j: JSON) {
        // A test lesson belongs to no lesson: no roadmap, no badge, nothing to complete
        guard !previewing, j["lessons"].exists || j["active_lesson"].exists else { return }
        let roadmap = j["lessons"].array.map(LessonInfo.init)
        if roadmap != lessons { lessons = roadmap }
        let active = ActiveLesson(j["active_lesson"])
        if active != activeLesson { activeLesson = active }
    }

    private func lessonCompleted(_ id: String?) -> Bool {
        guard let id else { return false }
        return lessons.first { $0.id == id }?.isCompleted ?? false
    }

    /// Straight after a lesson is completed: the card saying so. Returns true if the learner moves
    /// on to the next lesson (the rest of this batch is dropped and the feed plans afresh).
    private func celebrateLesson(_ id: String) async throws -> Bool {
        let done = lessons.first { $0.id == id }
        let next = lessons.first { !$0.isCompleted }
        let unit = next == nil
        showStage(true)
        stage.set("right")
        mic = .hidden
        caption = ""
        card = .lessonDone(LessonDoneCard(
            number: done?.number ?? 0, title: done?.title ?? "", nextTitle: next?.title, unitDone: unit,
            primaryLabel: unit ? "Continue" : "Next lesson →", secondaryLabel: unit ? "" : "Keep practising"))
        let pick = try await wait()
        if pick == 1 {
            selectedLessonId = nil
            queue = []
            restartBatches = true
            return true
        }
        // Keep practising: the feed stays on the lesson just finished
        if !unit, pick == 2 { selectedLessonId = id }
        return false
    }

    private func showStage(_ on: Bool) {
        stageVisible = on
        if !on { caption = "" }
    }

    /// A beat between a card appearing and the voice starting, so nothing speaks the instant it
    /// arrives: a short base, a little more when the character has only just come on, and time to
    /// read what the card says (capped, to stay brisk). Time already spent since `shown`, loading
    /// for instance, counts towards it.
    private func leadIn(since shown: ContinuousClock.Instant, reading: String = "", appeared: Bool = false) async throws {
        let words = reading.split(whereSeparator: { $0 == " " || $0 == "\n" }).count
        let want = 0.3 + (appeared ? 0.45 : 0) + min(1.0, 0.14 * Double(words))
        let spent = ContinuousClock.now - shown
        let left = want - (Double(spent.components.seconds) + Double(spent.components.attoseconds) / 1e18)
        if left > 0.02 { try await pause(left) }
        try check()
    }

    /// Say a line aloud. With `lips`, the character's mouth follows it: the voice waits until the mouth
    /// is ready too (briefly; it goes on alone if the stage doesn't answer), then both start together.
    /// The voice is the scene's character's own unless `voice` names another.
    private func say(_ text: String, rate: Float = 1, lips: Bool = true, voice: String? = nil) async {
        await speaker.speak(text, rate: rate, lips: lips ? stage.lips(for: text) : nil, voice: voice ?? Cast.voice(cast.key))
    }

    /// A line said by `who` when two share the plate (their mouth moves, the host listens), then the
    /// host has the plate's attention again; nil: the scene's character alone.
    private func say(as who: String?, _ text: String, rate: Float = 1) async {
        guard let who else { return await say(text, rate: rate) }
        stage.turn(to: who)
        speakerName = "Customer"
        await say(text, rate: rate, voice: Cast.voice(who))
        speakerName = nil
        stage.turn(to: cast.key)
    }

    /// The room under the next line, at what `listening` asks for (nothing for a clear line).
    private func roomUp(_ listening: Listening) {
        if listening.noise > 0 { ambience.start(scene: sceneKey, volume: listening.noise) } else { ambience.stopNow() }
    }

    /// The room fades out before the microphone opens, so the recogniser never hears it.
    private func roomDown() async { await ambience.stop() }

    /// Phrases are stored as fragments; on the page they are set as a line.
    private func capitalised(_ text: String) -> String {
        guard let i = text.firstIndex(where: \.isLetter) else { return text }
        return text.replacingCharacters(in: i...i, with: text[i].uppercased())
    }

    /// "Hola, buenos días" → "H___, b_____ d___": the shape of the answer without the answer.
    private func initials(_ text: String) -> String {
        var out = ""
        var inWord = false
        for ch in text {
            if ch.isLetter || ch.isNumber {
                out.append(inWord ? "_" : ch)
                inWord = true
            } else {
                out.append(ch)
                inWord = false
            }
        }
        return out
    }

    private func sayable(_ text: String) -> String { fill(text) { lesson["slots"][$0][0].string ?? "" } }

    private func fill(_ text: String, _ value: (String) -> String) -> String {
        var out = text
        while let r = out.range(of: #"\{\w+\}"#, options: .regularExpression) {
            out.replaceSubrange(r, with: value(String(out[r].dropFirst().dropLast())))
        }
        return out
    }

    // MARK: one learner turn

    /// Record until the learner taps the mic. While they speak the audio so far is re-recognised a
    /// few times a second; after a short silence the full steered recognition runs, so the text on
    /// the page is exactly what will be submitted.
    private func capture(
        lang: String, context: [String: Any?], replay: (() async -> Void)? = nil, expect: String = "", accept: Set<String> = []
    ) async throws -> Turn {
        liveText = ""
        liveSettled = false
        settled = nil
        replayUsed = false
        #if DEBUG
        // Screenshot and UI-test hook: HABLA_AUTO=right|wrong answers each turn without the microphone
        // HABLA_WAV=/path/clip.wav sends that recording through on-device recognition every turn
        if let path = ProcessInfo.processInfo.environment["HABLA_WAV"], let data = FileManager.default.contents(atPath: path) {
            mic = .listening
            try await pause(0.6)
            mic = .busy
            var body: [String: Any?] = context
            body["lang"] = lang
            body["margin"] = settings["asr_margin"].double ?? 6.0
            body["audio"] = data.base64EncodedString()
            let asr = try await API.post("/api/transcribe", body, timeout: 600)
            liveText = asr["text"].string ?? ""
            liveSettled = true
            print("HABLA_WAV turn:", lang, "->", liveText, "| kind:", asr["matched_kind"].string ?? "", "| ms:", asr["ms"].int ?? -1)
            return Turn(text: liveText, onsetMs: asr["onset_ms"].int, asr: asr)
        }
        if let auto = ProcessInfo.processInfo.environment["HABLA_AUTO"] {
            mic = .listening
            canReplay = replay != nil
            let answer = auto == "right" ? expect : (lang == "es" ? "no sé" : "I don't know")
            for word in answer.split(separator: " ") {
                try await pause(0.25)
                liveText += (liveText.isEmpty ? "" : " ") + word
            }
            liveSettled = true
            try await pause(0.8)
            canReplay = false
            mic = .busy
            return Turn(text: answer, onsetMs: 900)
        }
        #endif
        mic = .busy
        try await recorder.start()
        try check()
        self.replay = replay
        canReplay = replay != nil
        mic = .listening

        var body: [String: Any?] = context
        body["lang"] = lang
        body["margin"] = settings["asr_margin"].double ?? 6.0
        startLive(body, accept: accept)

        let choice = try await wait()
        if choice == skipChoice {
            live?.cancel()
            live = nil
            side?.cancel()
            side = nil
            canReplay = false
            mic = .hidden
            _ = recorder.stop()
            return Turn(skipped: true)
        }
        let ready = settled.flatMap { $0.epoch == recorder.epoch && $0.stamp == recorder.voiceAt ? $0.asr : nil }
        live?.cancel()
        live = nil
        side?.cancel()
        side = nil
        canReplay = false
        mic = .busy
        let rec = recorder.stop()

        if let ready {
            return Turn(text: ready["text"].string ?? "", onsetMs: rec.onsetMs ?? ready["onset_ms"].int, asr: ready)
        }
        guard rec.seconds >= 0.2 else {
            throw APIError(message: "No sound reached the recorder. Check the microphone, then try again.")
        }
        guard let wav = rec.wav else { return Turn() }
        body["audio"] = wav
        do {
            let asr = try await API.post("/api/transcribe", body, timeout: 90)
            try check()
            liveText = asr["text"].string ?? ""
            liveSettled = true
            return Turn(text: liveText, onsetMs: rec.onsetMs ?? asr["onset_ms"].int, asr: asr)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            return Turn(error: true)
        }
    }

    /// `accept` holds the expected answers (see `plain`). Once the settled transcript is exactly one
    /// of them there is nothing to wait for, so the turn sends itself.
    private func startLive(_ body: [String: Any?], accept: Set<String>) {
        live?.cancel()
        live = Task { [self] in
            var sentAt: CFTimeInterval = 0
            var settledFor: CFTimeInterval = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(220))
                if Task.isCancelled { return }
                let stamp = recorder.voiceAt
                guard recorder.isActive, !recorder.isPaused, stamp > 0 else { continue }
                let epoch = recorder.epoch
                let quiet = CACurrentMediaTime() - stamp > 0.55
                if quiet ? settledFor == stamp : stamp <= sentAt { continue }
                sentAt = CACurrentMediaTime()
                guard let wav = recorder.snapshot() else { continue }
                var b = body
                b["audio"] = wav
                if quiet {
                    settledFor = stamp
                    b["kind"] = "settle"
                    guard let asr = try? await API.post("/api/transcribe", b, timeout: 30) else { continue }
                    if !Task.isCancelled, epoch == recorder.epoch, recorder.voiceAt == stamp {
                        settled = (stamp, epoch, asr)
                        liveText = asr["text"].string ?? ""
                        liveSettled = !liveText.isEmpty
                        if accept.contains(plain(liveText)) {
                            resolve(0)
                            return
                        }
                    }
                } else {
                    guard let r = try? await API.post("/api/transcribe/partial", b, timeout: 8) else { continue }
                    if !Task.isCancelled, epoch == recorder.epoch, let t = r["text"].string, !t.isEmpty {
                        liveText = t
                        liveSettled = false
                    }
                }
            }
        }
    }

    // MARK: session replay

    /// One thing the learner did, written to the session log on this device (`SessionLog`): the
    /// entry as it was served, what was shown, what was heard, how it was graded and what followed.
    private func record(
        _ act: Activity?, kind: String, item: JSON = .null, label: String? = nil, shown: [String: Any?] = [:], turn: Turn? = nil,
        hinted: Int = 0, usedReplay: Bool = false, gradeRequest: [String: Any?]? = nil, grade: JSON = .null,
        penaltyRequest: [String: Any?]? = nil, penalty: JSON? = nil, extra: [String: Any?] = [:]
    ) async {
        var body: [String: Any?] = ["kind": kind, "scene": sceneKey, "n": number, "test": previewing, "label": label]
        body["shown"] = shown.mapValues { $0 ?? NSNull() }
        if let act {
            body["activity"] = act.raw.any
            body["tries"] = act.tries
        }
        if item.exists { body["item"] = item.any }
        if let turn {
            body["answer"] = [
                "transcript": turn.text, "onset_ms": turn.onsetMs ?? NSNull(), "skipped": turn.skipped, "error": turn.error,
                "hinted": hinted, "used_replay": usedReplay, "asr": turn.asr.any, "clip_id": turn.asr["clip_id"].string ?? NSNull(),
            ] as [String: Any]
        }
        if let gradeRequest { body["grade_request"] = gradeRequest.mapValues { $0 ?? NSNull() } }
        if grade.exists { body["grade"] = grade.any }
        if let penaltyRequest { body["penalty_request"] = penaltyRequest.mapValues { $0 ?? NSNull() } }
        if let penalty, penalty.exists { body["penalty"] = penalty.any }
        for (k, v) in extra { body[k] = v }
        _ = try? await API.post("/api/replay/record", body, timeout: 10)
    }

    // MARK: the feed

    private func runFeed() async throws {
        while true {
            var query = ["scene": sceneKey, "n": "6", "batch": String(batch), "exclude": recent.suffix(6).joined(separator: ",")]
            if let selectedLessonId { query["lesson"] = selectedLessonId }
            let feed = try await API.get("/api/feed", query)
            try check()
            applyLessons(feed)

            // Cards missed at the end of the last batch come back a couple of cards into this one
            var next = feed["activities"].array.map(Activity.init)
            for card in carry {
                if let dup = next.firstIndex(where: { $0.same(as: card) }) { next.remove(at: dup) }
                next.insert(card, at: min(2, next.count))
            }
            carry = []
            if offerHeld() { next.removeAll { $0.type == "roleplay" } }

            if next.isEmpty {
                queue = []
                showStage(false)
                mic = .hidden
                card = .fin
                let pick = try await wait()
                if pick == 1 { try await runRoleplay(mode: "full") } else { return }
                continue
            }

            queue = next
            while !queue.isEmpty {
                let act = queue.removeFirst()
                number += 1
                let retry = try await run(act)
                try check()
                if let id = act.item["id"].string { recent.append(id) }
                if retry {
                    // Missed: no retry screen. The card simply returns two cards later (twice at most).
                    act.tries += 1
                    if act.tries <= 2 {
                        if queue.filter({ !$0.isScene }).count >= 2 { queue.insert(act, at: 2) } else { carry.append(act) }
                    }
                }
            }
            if restartBatches {
                // On to the next lesson: its feed starts from the beginning
                restartBatches = false
                batch = 0
                carry = []
            } else {
                batch += 1
            }
            try await refreshLesson()
            try check()
        }
    }

    /// One entry of the feed. Returns true if it was missed and should come back.
    private func run(_ act: Activity) async throws -> Bool {
        switch act.type {
        case "intro": return try await runIntro(act)
        case "roleplay": try await runOffer(act)
        case "mini_roleplay": try await runMiniRoleplay(act)
        case "comprehension": try await runComprehension(act)
        case "micro_exchange": try await runMicroExchange(act)
        case "pivot": return try await runPivot(act)
        case "hear_check": return try await runClip(act)
        default: return try await runDrill(act)
        }
        return false
    }

    /// New phrase: see it, hear it, say it. If the recogniser hears the phrase, that is a pass.
    /// A phrase the learner only ever hears is seen and heard, twice, and not said.
    private func runIntro(_ act: Activity) async throws -> Bool {
        guard let id = act.chunkIDs.first(where: { lesson["chunks"][$0].exists }) else { return false }
        let c = lesson["chunks"][id]
        // A frame and its first filler share a card ("En tamaño pequeño"): both are introduced by it
        let seen = act.chunkIDs.filter { lesson["chunks"][$0].exists }
        let phrase = act.phrase ?? sayable(c["text_es"].string ?? "")
        var note = c["explainer_note"].string ?? ""
        if !act.also.isEmpty {
            // Words the learner will recognise get a mention here instead of a card of their own
            note += (note.isEmpty ? "" : " ") + "Also works with " + act.also.joined(separator: ", ") + "."
        }
        var intro = IntroCard(
            phrase: capitalised(phrase),
            english: act.english ?? fill(c["english"].string ?? "") { _ in "…" },
            note: note, listenOnly: act.listenOnly)
        showStage(false)
        mic = .hidden
        liveText = ""
        card = .intro(intro)

        // Time to read the phrase and what it means before hearing it
        try await leadIn(since: .now, reading: intro.phrase + " " + intro.english)
        await say(phrase, rate: 0.9, lips: false)
        try check()

        if act.listenOnly {
            // Something the learner will only ever hear: once more, slower, and that is the
            // introduction. Its first listening entry follows.
            try await pause(0.7)
            await say(phrase, rate: 0.8, lips: false)
            try check()
            try await pause(1.2)
            _ = try? await API.post("/api/intro/seen", ["chunks": seen])
            await record(act, kind: "intro", label: "New phrase · to recognise",
                         shown: ["phrase": intro.phrase, "english": intro.english, "note": intro.note, "listen_only": true])
            return false
        }

        intro.status = .saying
        card = .intro(intro)
        let turn = try await capture(
            lang: "es",
            context: ["expected": [phrase], "enable_boost": false, "intro_chunk": id],
            replay: { [self] in await say(phrase, rate: 0.8, lips: false) },
            expect: phrase, accept: [plain(phrase)])
        mic = .hidden
        let ok = !turn.text.isEmpty && plain(turn.text) == plain(phrase)
        if let clip = turn.asr["clip_id"].string {
            Task { _ = try? await API.post("/api/clip/outcome", ["clip_id": clip, "task": "intro", "passed": ok, "expected": phrase, "heard": turn.text]) }
        }
        if ok {
            intro.status = .right
            card = .intro(intro)
            try await pause(0.9)
        } else {
            intro.status = .again
            card = .intro(intro)
            await say(phrase, rate: 0.8, lips: false)
            try check()
            try await pause(0.4)
        }
        let lastTry = act.tries >= 2
        if ok || lastTry { _ = try? await API.post("/api/intro/seen", ["chunks": seen]) }
        await record(act, kind: "intro", label: "New phrase", shown: ["phrase": intro.phrase, "english": intro.english, "note": intro.note, "expected": phrase],
                     turn: turn, usedReplay: replayUsed, extra: ["passed": ok, "marked_introduced": ok || lastTry])
        return !(ok || lastTry)
    }

    /// translate: say an English prompt in Spanish.
    /// listen:    the character says a line; say what it means in English.
    /// reply:     the character says a line; answer it in Spanish.
    /// hear_check: the character (or a second voice) says a line; answer a short question in English.
    /// assemble:  say in Spanish what the learner's plan (a state card) asks for.
    /// Rung 2 (state_reply · stance_react · answer_and_steer): the character says
    ///            something unpredictable; answer it from the plan. Graded twice over: was the line
    ///            understood (comprehension), and was the Spanish right (production).
    /// One attempt per card; a missed card comes back two cards later. `beat` overrides the item
    /// (a pivot's second beat), `header` the entry label and `task` the grading task.
    /// `heard`: the line was played for an earlier question about it; it is not played again
    /// (the replay button still does).
    private func runDrill(_ act: Activity, beat: JSON? = nil, header: String? = nil, task: String? = nil, heard: Bool = false) async throws -> Bool {
        let item = beat ?? act.item
        let prod = item["kind"].string == "prod"
        let itemID = item["id"].string ?? ""
        let hear = act.type == "hear_check"
        let coupled = Activity.coupledTypes.contains(act.type) || (item["coupled"].bool ?? false) || item["stimulus_check"].exists
        let cueText: String?
        let cueGloss: String?
        if act.type == "reply" {
            cueText = act.cue["text_es"].string
            cueGloss = act.cue["english_gloss"].string
        } else if coupled {
            cueText = item["cue_es"].string.flatMap { $0.isEmpty ? nil : $0 }
            cueGloss = item["cue_en"].string
        } else {
            cueText = prod ? nil : item["text_es"].string
            cueGloss = prod ? nil : item["english_gloss"].string
        }
        // A second speaker for some lines (a customer heard in a hear check): they join the scene's
        // character on the plate and say the line in their own voice
        let named = item["speaker"].string ?? item["voice"].string.flatMap(Cast.character(forVoice:))
        let guest = named.flatMap { Cast.isCast($0) && $0 != cast.key ? $0 : nil }
        // How the line is heard: quicker and in a busier room the more room the learner's budget leaves
        let listening = cueText == nil ? Listening.clear : Listening.forEntry(
            load: act.load, budget: act.budget, settings: settings, fresh: act.isRepair || act.tries > 0)
        let stateCard = StateCard(item["state_card"], changed: item["changed_slots"].strings)

        let prompt: String
        switch act.type {
        case "listen": prompt = "What did \(cast.name) say?"
        case "hear_check": prompt = item["question_en"].string ?? "What did you hear?"
        // Rung 2 never prints the English of the answer before it is given: the plan and the line are the prompt
        default: prompt = coupled ? "" : (item["prompt_en"].string ?? "")
        }
        var d = DrillCard(type: act.type, prompt: prompt)
        d.header = header ?? Self.drillHeader(act.type)
        d.stateCard = stateCard
        d.coupled = coupled
        if stateCard != nil {
            d.instruction = coupled
                ? (item["instruction_en"].string ?? "\(cast.name) says something. Answer from your plan.")
                : (item["prompt_en"].string ?? "Say what your plan asks for.")
        }
        if coupled { d.hintLead = item["hint_en"].string ?? "" }
        // Help on request: first a nudge, then the answer itself
        let key = (prod ? item["target_es"].string : item["english_gloss"].string) ?? ""
        d.hints = prod ? [initials(key), key] : [cueText ?? "", key]
        d.speaker = guest.map { _ in "Customer" }
        d.conditions = listening.label(place: Cast.place(sceneKey))
        var accept = Set((item["asr_steering"]["expected"].strings + (prod ? item["accepted_es"].strings : item["accepted_en"].strings)).map(plain))
        accept.insert(plain(key))
        accept.remove("")
        hintLevel = 0
        mic = .hidden
        liveText = ""
        let appeared = d.onStage && !stageVisible
        if let guest, d.onStage { stage.setDuo(host: cast.key, guest: guest) }
        defer { if guest != nil { stage.endDuo() } }
        showStage(d.onStage)
        if !d.onStage || coupled || hear { caption = "" }
        card = .drill(d)

        if cueText != nil, heard {
            stage.set("idle")
        } else if let cueText {
            stage.set("idle")
            // The room comes up with the card; the prompt (or the plan) is read before anyone speaks
            roomUp(listening)
            let reading = coupled ? d.instruction + " " + (stateCard?.allLabels ?? "") : d.prompt
            try await leadIn(since: .now, reading: reading, appeared: appeared || guest != nil)
            await say(as: guest, cueText, rate: listening.rate)
            await roomDown()
            try check()
        } else if stateCard != nil {
            // Time to take in the plan before the microphone opens
            try await leadIn(since: .now, reading: d.instruction + " " + (stateCard?.allLabels ?? ""))
        }

        if d.onStage { stage.set("listen") }
        let turn = try await capture(
            lang: prod ? "es" : "en",
            context: ["scene": sceneKey, "item_id": itemID, "variant_id": item["active_variant_id"].string],
            replay: cueText.map { line in { [self] in await say(as: guest, line, rate: 0.8) } },
            expect: key, accept: accept)
        let hinted = hintLevel
        let usedReplay = replayUsed
        let gradeTask = task ?? act.type

        stage.set("think")
        var g: JSON = .obj(["verdict": .str("red"), "reason": .str("error")])
        let gradeBody: [String: Any?] = [
            "scene": sceneKey, "item": itemID, "variant_id": item["active_variant_id"].string,
            "transcript": turn.text, "onset_ms": turn.onsetMs, "quiet": hinted == 1,
            "asr_steered": turn.asr["steered"].bool ?? false, "asr_gap": turn.asr["gap"].double,
            "clip_id": turn.asr["clip_id"].string, "commit_srs": hinted < 2, "task": gradeTask,
            "used_replay": usedReplay, "hinted": hinted,
        ]
        if !turn.error {
            do {
                g = try await API.post("/api/grade", gradeBody)
            } catch is CancellationError {
                throw CancellationError()
            } catch {}
        }
        try check()
        mic = .hidden

        let verdict = g["verdict"].string ?? "red"
        let reason = g["reason"].string ?? ""
        let target = g["target"].string ?? item["target_es"].string ?? ""
        // Session replay: this answer, with the miss that followed it if there was one
        let shown: [String: Any?] = [
            "prompt": d.prompt, "instruction": d.instruction, "cue_es": cueText, "cue_en": cueGloss, "expected": key,
            "conditions": d.conditions, "task": gradeTask, "speaker": guest, "listening_rate": Double(listening.rate),
            "line_already_heard": heard,
        ]
        func log(penaltyRequest: [String: Any?]? = nil, penalty: JSON? = nil) async {
            await record(act, kind: "drill", item: beat ?? .null, label: d.header ?? act.type, shown: shown, turn: turn,
                         hinted: hinted, usedReplay: usedReplay, gradeRequest: turn.error ? nil : gradeBody, grade: g,
                         penaltyRequest: penaltyRequest, penalty: penalty)
        }
        let penalised = verdict == "red" && reason != "no_speech" && reason != "error" && hinted < 2
        if !penalised { await log() }
        // Rung 2: was the character's line understood, apart from how the Spanish came out
        let compMiss = coupled && (reason == "comprehension_mismatch" || g["comp_verdict"].string == "red")
        d.said = turn.text
        d.answer = prod ? target : cueText
        d.gloss = prod ? nil : cueGloss
        if coupled {
            d.cueEs = cueText
            d.cueEn = cueGloss
            d.understood = !compMiss && g["comp_verdict"].string == "green"
        }
        if !prod || coupled, let cueText { caption = cueText }

        if verdict == "green" {
            stage.set("right")
            d.stamp = .right
            card = .drill(d)
            try await pause(prod ? (coupled ? 1.5 : 1.0) : 1.8)
            return false
        }

        if verdict != "red" {
            stage.set("idle")
            d.stamp = .almost
            d.title = (g["partial"].bool ?? false) ? "Almost" : "A more natural way"
            card = .drill(d)
            if prod { await say(target, rate: 0.9, lips: false) }
            try check()
            try await pause(1.2)
            return false
        }

        stage.set("missed")
        if reason == "no_speech" || reason == "error" {
            d.answer = nil
            d.gloss = nil
            d.cueEs = nil
            d.cueEn = nil
            d.understood = false
            d.title = reason == "error" ? "Could not check that" : "Didn’t catch that"
            card = .drill(d)
            try await pause(1.4)
        } else {
            let failed = g["failed"].strings
            if hinted < 2 {
                var body: [String: Any?] = [
                    "scene": sceneKey, "item": itemID, "variant_id": item["active_variant_id"].string,
                    "trace": prod && !compMiss ? "p" : "c",
                    "codes": failed.isEmpty ? item["meaning_codes"].strings : failed,
                    "load_weight": item["complexity"].int == 1 ? 0.6 : 1.0,
                    "transcript": turn.text, "task": gradeTask, "reason": reason,
                ]
                if compMiss {
                    // The line was misunderstood: what was heard in it is penalised, not the Spanish
                    let chunks = g["comp_chunks"].strings
                    let codes = g["comp_codes"].strings
                    body["chunks"] = chunks.isEmpty ? item["cue_chunks"].strings : chunks
                    body["codes"] = codes.isEmpty ? item["cue_codes"].strings : codes
                }
                let missed = try? await API.post("/api/srs/penalty", body)
                await log(penaltyRequest: body, penalty: missed)
                try check()
                // The phrase that went wrong comes straight back on its own, before the card itself returns
                if let repair = missed?["repair"], repair.exists, repair["type"].string != nil, !act.isRepair, act.tries == 0 {
                    queue.insert(Activity(repair), at: 0)
                }
            }
            d.stamp = .missed
            if reason == "wrong_language" {
                d.title = prod ? "In Spanish" : "In English"
            } else if compMiss {
                d.title = "Check what \(cast.name) asked"
                d.misheard = true
            }
            card = .drill(d)
            if compMiss, let cueText {
                // The line that was misheard, again and slower; then the answer it wanted
                await say(as: guest, cueText, rate: 0.85)
                try check()
                try await pause(0.4)
                await say(target, rate: 0.9, lips: false)
            } else if prod {
                await say(target, rate: 0.9, lips: false)
            } else if let cueText {
                await say(as: guest, cueText, rate: 0.85)
            }
            try check()
            try await pause(1.5)
        }
        return true
    }

    /// hear_check: one clip, then every question the planner kept about it, one after another. The
    /// clip plays once; each question is graded (and scheduled) on its own. A missed first question
    /// brings the clip back later; a missed later one is only marked down.
    private func runClip(_ act: Activity) async throws -> Bool {
        let more = act.item["followups"].array
        if more.isEmpty { return try await runDrill(act) }
        let total = more.count + 1
        if try await runDrill(act, header: "Listen · 1 of \(total)") { return true }
        for (i, q) in more.enumerated() {
            try check()
            try await pause(0.4)
            _ = try await runDrill(act, beat: q, header: "Listen · \(i + 2) of \(total)", heard: true)
        }
        return false
    }

    /// The label over a drill, by its type ("Reply · in Spanish").
    private static func drillHeader(_ type: String) -> String? {
        switch type {
        case "hear_check": return "Listen · in English"
        case "assemble": return "Assemble · in Spanish"
        case "pivot": return "Say · 1 of 2"
        case "state_reply": return "Reply · in Spanish"
        case "stance_react": return "React · in Spanish"
        case "answer_and_steer": return "Reply & ask · in Spanish"
        default: return nil
        }
    }

    /// pivot: say the plan, then the same plan with a tag or two switched. Each beat is graded (and
    /// scheduled) on its own; a missed first beat ends the entry there.
    private func runPivot(_ act: Activity) async throws -> Bool {
        let step2 = act.item["step2"]
        guard step2.exists else { return try await runDrill(act, header: "Assemble · in Spanish", task: "pivot") }
        if try await runDrill(act, header: "Say · 1 of 2", task: "pivot") { return true }
        try check()
        try await pause(0.6)
        return try await runDrill(act, beat: step2, header: "Switch · 2 of 2", task: "pivot")
    }

    // MARK: conversations

    private func runOffer(_ act: Activity) async throws {
        showStage(true)
        stage.set("right")
        mic = .hidden
        let m = act.mission
        if m.exists {
            card = .offer(OfferCard(
                kindLabel: act.isCapstone ? "Mission · lesson capstone" : "Mission",
                title: m["title"].string ?? "Talk to \(cast.name)",
                brief: m["brief"].string ?? "",
                goals: m["goal_hints"].strings,
                stateCard: StateCard(m["state_card"])))
        } else {
            card = .offer(OfferCard(
                kindLabel: act.isCapstone ? "Role-play · lesson capstone" : "Role-play",
                title: "Ready to talk to \(cast.name)?"))
        }
        if try await wait() == 1 { try await runRoleplay(mode: act.mode, mission: m, lessonId: act.lessonId) }
    }

    private func runRoleplay(mode: String, mission: JSON = .null, microExchange: JSON = .null, lessonId: String? = nil) async throws {
        while try await roleplayOnce(mode: mode, mission: mission, microExchange: microExchange, lessonId: lessonId) {}
    }

    /// A micro-exchange: a 2–3 turn slice of the conversation, entered mid-scene and answered from
    /// the learner's plan. Done once played through.
    private func runMicroExchange(_ act: Activity) async throws {
        let mx = act.microExchange
        guard mx.exists else { return }
        let mxId = mx["id"].string ?? ""
        showStage(true)
        stage.set("right")
        mic = .hidden
        liveText = ""
        caption = ""
        card = .offer(OfferCard(
            kindLabel: act.isCapstone ? "Micro-exchange · lesson capstone" : "Micro-exchange",
            title: mx["title"].string ?? "Talk to \(cast.name)",
            brief: mx["brief"].string ?? "",
            stateCard: StateCard(mx["state_card"])))
        guard try await wait() == 1 else { return }
        try await runRoleplay(mode: "mini", microExchange: mx, lessonId: act.lessonId ?? mx["lesson_id"].string)
        if !mxId.isEmpty {
            _ = try? await API.post("/api/stage/done", ["scene": sceneKey, "stage": "mx:\(mxId)"])
            try check()
        }
    }

    /// One conversation. Returns true if the learner wants another go.
    private func roleplayOnce(mode: String, mission: JSON = .null, microExchange: JSON = .null, lessonId: String? = nil) async throws -> Bool {
        showStage(true)
        stage.set("idle")
        mic = .hidden
        liveText = ""
        var r = RoleCard()
        if mission.exists {
            r.missionTitle = mission["title"].string ?? ""
            r.missionBrief = mission["brief"].string ?? ""
            r.stateCard = StateCard(mission["state_card"])
        } else if microExchange.exists {
            r.missionKind = "Micro-exchange"
            r.missionTitle = microExchange["title"].string ?? ""
            r.missionBrief = microExchange["brief"].string ?? ""
            r.stateCard = StateCard(microExchange["state_card"])
        }
        roleLive = (nil, mode, [])
        card = .role(r)
        var opening = true
        let lessonWasDone = lessonCompleted(lessonId)

        var body: [String: Any?] = ["scene": sceneKey, "mode": mode]
        if mission.exists { body["mission"] = mission.any }
        if microExchange.exists {
            // Merged onto the blackboard before the opening beat, so the slice starts mid-scene
            body["micro_exchange"] = microExchange.any
            if let id = microExchange["id"].string { body["micro_exchange_id"] = id }
            if microExchange["initial_blackboard"].exists { body["initial_blackboard"] = microExchange["initial_blackboard"].any }
        }
        var state = try await API.post("/api/roleplay/start", body)
        try check()
        let session = state["session"].string ?? ""
        roleLive?.session = session
        var stuck: [String] = []

        func goals(_ j: JSON) -> [Goal] {
            j.array
                .filter { !["closed", "greeted"].contains($0["slot"].string ?? "") }
                // The cloud lists only what this conversation asks for; an older one lists every slot
                .prefix(j.array.contains { $0["goal"].bool ?? false } ? 8 : 4)
                .map { Goal(id: $0["slot"].string ?? "", label: $0["label"].string ?? "", done: $0["done"].bool ?? false) }
        }

        while true {
            roleNPC = state["npc"]
            roleTip = state["suggestions"][0]
            let line = roleNPC["text_es"].string ?? ""
            r.goals = goals(state["goal_checks"])
            r.rung = 0
            r.hint = (state["fallback"].bool ?? false) ? [HintLine(kind: .line, text: line)] : []
            // Phrases the learner has never been introduced to are explained as they come up
            r.hint += roleNPC["new_chunks"].array.prefix(2).compactMap { c in
                guard let es = c["text_es"].string, let en = c["english"].string else { return nil }
                return HintLine(kind: .tip, text: "New: “\(es)” means “\(en)”")
            }
            card = .role(r)
            // The line stays unprinted until the learner asks to see it; only a repair line is shown
            caption = (state["fallback"].bool ?? false) ? line : ""

            // Opening line only: time to take in the character and the goals before they speak
            if opening {
                opening = false
                try await leadIn(since: .now, reading: r.goals.map(\.label).joined(separator: " "), appeared: true)
            }
            await say(line)
            try check()

            stage.set("listen")
            let turn = try await capture(lang: "es", context: ["session": session], expect: roleTip["text_es"].string ?? "")
            if case .role(let now) = card { r = now }

            stage.set("think")
            let step = try await API.post(
                "/api/roleplay/step",
                [
                    "session": session, "transcript": turn.text, "onset_ms": turn.onsetMs, "rung": r.rung,
                    "quiet": false, "clip_id": turn.asr["clip_id"].string,
                ])
            await record(
                nil, kind: "roleplay_turn", label: mission["title"].string ?? microExchange["title"].string ?? "Conversation · \(mode)",
                shown: ["cue_es": line, "cue_en": roleNPC["english_gloss"].string, "expected": roleTip["text_es"].string,
                        "task": "roleplay", "mode": mode, "help_rung": r.rung, "beat": roleNPC["beat_id"].string],
                turn: turn, extra: ["step": step.any])
            try check()
            mic = .hidden
            liveText = ""
            stuck += step["micro_drills_added"].strings.filter { !stuck.contains($0) }
            roleLive?.stuck = stuck
            r.goals = goals(step["goal_checks"])
            card = .role(r)
            stage.set(step["status"].string == "ROUTED" ? "idle" : "missed")

            if step["finished"].bool ?? false {
                // Every goal is met: the character's last line closes the conversation
                if let last = step["npc"]["text_es"].string, !last.isEmpty, step["npc"]["beat_id"].string != "fallback" {
                    roleNPC = step["npc"]
                    r.hint = []
                    r.rung = 0
                    card = .role(r)
                    await say(last)
                    try check()
                    try await pause(0.6)
                }
                break
            }
            state = step
        }
        roleLive = nil

        try await refreshLesson()
        try check()
        // Finishing a lesson's capstone mission completes the lesson
        if let lessonId, !lessonWasDone, lessonCompleted(lessonId) {
            _ = try await celebrateLesson(lessonId)
            return false
        }
        stage.set("right")
        caption = ""
        let phrases = stuck.compactMap { lesson["chunks"][$0]["text_es"].string }.prefix(4).map { sayable($0) }
        card = .roleDone(title: mode == "full" ? "Conversation complete" : "Nicely done", phrases: Array(phrases))
        return try await wait() == 2
    }

    // MARK: scripted exchanges

    /// An on-rails exchange with the character: a few fixed turns, each prompted in English and
    /// answered in Spanish. Finishing it may complete the lesson.
    private func runMiniRoleplay(_ act: Activity) async throws {
        let rail = act.miniRoleplay
        let railId = rail["id"].string ?? ""
        let title = rail["title"].string ?? "Mini role-play"
        let turns = rail["turns"].array
        guard !railId.isEmpty, !turns.isEmpty else { return }
        let lessonId = act.lessonId ?? rail["lesson_id"].string

        if act.isPractice {
            // An exchange as everyday practice: straight in, and on to the next card after it
            try await playRail(rail, title: title, turns: turns, act: act)
            _ = try? await API.post("/api/stage/done", ["scene": sceneKey, "stage": "xch:\(railId)"])
            try check()
            try await pause(0.6)
            return
        }

        showStage(true)
        stage.set("right")
        mic = .hidden
        liveText = ""
        card = .offer(OfferCard(
            kindLabel: act.isCapstone ? "Mini role-play · lesson capstone" : "Mini role-play",
            title: title, brief: rail["brief"].string ?? "", goals: rail["goal_summary"].strings))
        guard try await wait() == 1 else { return }

        while true {
            try await playRail(rail, title: title, turns: turns, act: act)

            // Whether this exchange finishes the lesson: checked before and after marking it done
            let lessonWasDone = lessonCompleted(lessonId)
            _ = try? await API.post("/api/stage/done", ["scene": sceneKey, "stage": "rail:\(railId)"])
            try check()
            try await refreshLesson()
            try check()
            if let lessonId, !lessonWasDone, lessonCompleted(lessonId) {
                _ = try await celebrateLesson(lessonId)
                return
            }

            showStage(true)
            stage.set("right")
            mic = .hidden
            caption = ""
            card = .roleDone(title: "Nicely done", phrases: [])
            if try await wait() != 2 { return }
        }
    }

    /// The turns of a scripted exchange, then the character's closing line.
    private func playRail(_ rail: JSON, title: String, turns: [JSON], act: Activity? = nil) async throws {
        let goalLabels = rail["goal_summary"].strings
        func goals(upTo done: Int) -> [Goal] {
            // Goals and turns need not match one for one: a goal is done in proportion to the turns
            let reached = turns.isEmpty ? 0 : Int((Double(done) / Double(turns.count) * Double(goalLabels.count)).rounded(.down))
            return goalLabels.enumerated().map { Goal(id: "\($0.offset)", label: $0.element, done: $0.offset < reached) }
        }

        var opening = true
        for (ti, turn) in turns.enumerated() {
            let turnId = turn["id"].string ?? turn["turn_id"].string ?? ""
            let npcEs = turn["npc_es"].string ?? ""
            let target = turn["target_es"].string ?? ""
            var accept = Set((turn["accepted_es"].strings + [target]).map(plain))
            accept.remove("")
            let hintEn = turn["hint_en"].string ?? ""
            var replayLine: (() async -> Void)?
            if !npcEs.isEmpty { replayLine = { [self] in await say(npcEs, rate: 0.85) } }

            var attempt = 0
            while true {
                var m = MiniRoleplayCard(
                    title: title, turnIndex: ti, turnTotal: turns.count, goals: goals(upTo: ti),
                    npcEs: npcEs, npcEn: turn["npc_en"].string ?? "", promptEn: turn["prompt_en"].string ?? "",
                    hintEn: hintEn, hints: [initials(target), target])
                m.attempt = attempt
                if attempt > 0 {
                    m.note = "Try again"
                    m.showNpcText = true
                }
                showStage(true)
                stage.set("idle")
                hintLevel = 0
                mic = .hidden
                liveText = ""
                caption = m.showNpcText ? npcEs : ""
                card = .miniRoleplay(m)

                if opening {
                    opening = false
                    try await leadIn(since: .now, reading: m.promptEn, appeared: true)
                }
                if !npcEs.isEmpty, attempt == 0 {
                    await say(npcEs)
                    try check()
                }

                stage.set("listen")
                let turnResult = try await capture(
                    lang: "es", context: ["scene": sceneKey, "item_id": turnId],
                    replay: replayLine,
                    expect: target, accept: accept)
                let hinted = hintLevel
                let usedReplay = replayUsed
                // Session replay: one record per attempt at a turn
                let label = "Turn \(ti + 1) of \(turns.count)" + (attempt > 0 ? " · try \(attempt + 1)" : "")
                let shown: [String: Any?] = [
                    "cue_es": npcEs, "cue_en": turn["npc_en"].string, "prompt": turn["prompt_en"].string, "expected": target,
                    "hint": hintEn, "task": "mini_roleplay", "attempt": attempt,
                ]
                // The first hint may have printed the character's line meanwhile
                if case .miniRoleplay(let now) = card { m = now }
                if turnResult.skipped {
                    await record(act, kind: "exchange_turn", item: turn, label: label, shown: shown, turn: turnResult, hinted: hinted, usedReplay: usedReplay)
                    m.answer = target
                    m.note = "Skipped"
                    m.showNpcText = true
                    card = .miniRoleplay(m)
                    stage.set("idle")
                    await say(target, rate: 0.9, lips: false)
                    try check()
                    try await pause(0.8)
                    break
                }

                stage.set("think")
                var g: JSON = .obj(["verdict": .str("red"), "reason": .str("error")])
                let gradeBody: [String: Any?] = [
                    "scene": sceneKey, "item": turnId, "transcript": turnResult.text, "onset_ms": turnResult.onsetMs,
                    "quiet": hinted == 1, "asr_steered": turnResult.asr["steered"].bool ?? false,
                    "asr_gap": turnResult.asr["gap"].double, "clip_id": turnResult.asr["clip_id"].string,
                    "commit_srs": hinted < 2, "task": "mini_roleplay",
                ]
                if !turnResult.error {
                    do {
                        g = try await API.post("/api/grade", gradeBody)
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch {}
                }
                try check()
                mic = .hidden

                let verdict = g["verdict"].string ?? "red"
                var penaltyBody: [String: Any?]?
                var penaltyResult: JSON?
                if verdict != "red" {
                    await record(act, kind: "exchange_turn", item: turn, label: label, shown: shown, turn: turnResult, hinted: hinted,
                                 usedReplay: usedReplay, gradeRequest: gradeBody, grade: g)
                }
                m.said = turnResult.text
                m.answer = target
                m.showNpcText = true
                caption = npcEs

                if verdict == "green" {
                    stage.set("right")
                    m.stamp = .right
                    m.note = nil
                    card = .miniRoleplay(m)
                    try await pause(1.0)
                    break
                }
                if verdict != "red" {
                    stage.set("idle")
                    m.stamp = .almost
                    m.note = (g["partial"].bool ?? false) ? "Almost" : "A more natural way"
                    card = .miniRoleplay(m)
                    await say(target, rate: 0.9, lips: false)
                    try check()
                    try await pause(1.2)
                    break
                }

                stage.set("missed")
                let reason = g["reason"].string ?? ""
                if reason == "no_speech" || reason == "error" {
                    m.answer = nil
                    m.note = reason == "error" ? "Could not check that" : "Didn’t catch that"
                } else {
                    m.stamp = .missed
                    m.note = reason == "wrong_language" ? "In Spanish" : "Try again"
                    if hinted < 2 {
                        let failed = g["failed"].strings
                        let body: [String: Any?] = [
                            "scene": sceneKey, "item": turnId, "trace": "p",
                            "codes": failed.isEmpty ? turn["meaning_codes"].strings : failed,
                            "load_weight": 1.0, "transcript": turnResult.text, "task": "mini_roleplay",
                        ]
                        penaltyBody = body
                        penaltyResult = try? await API.post("/api/srs/penalty", body)
                        try check()
                    }
                }
                await record(act, kind: "exchange_turn", item: turn, label: label, shown: shown, turn: turnResult, hinted: hinted,
                             usedReplay: usedReplay, gradeRequest: turnResult.error ? nil : gradeBody, grade: g,
                             penaltyRequest: penaltyBody, penalty: penaltyResult)
                card = .miniRoleplay(m)
                if m.answer != nil { await say(target, rate: 0.85, lips: false) }
                try check()
                try await pause(1.4)
                attempt += 1
                // Two more tries at most, then the exchange moves on: nobody is stuck on a turn
                if attempt > 2 { break }
            }
        }

        // Every turn done: the character closes the exchange
        let closing = rail["closing_es"].string ?? ""
        guard !closing.isEmpty else { return }
        var m = MiniRoleplayCard(
            title: title, turnIndex: turns.count, turnTotal: turns.count, goals: goals(upTo: turns.count),
            npcEs: closing, npcEn: rail["closing_en"].string ?? "", showNpcText: true, promptEn: "")
        m.closing = closing
        m.closingEn = rail["closing_en"].string
        showStage(true)
        stage.set("idle")
        mic = .hidden
        liveText = ""
        caption = closing
        card = .miniRoleplay(m)
        await say(closing)
        try check()
        stage.set("right")
        try await pause(0.6)
    }

    // MARK: listening conversations

    /// A conversation between the character and a customer, listened to first (as often as the
    /// learner likes), then a few questions about it answered in English. The two are on the plate
    /// together while it plays: whoever has the line speaks it, and the other listens.
    private func runComprehension(_ act: Activity) async throws {
        let conv = act.conversation
        let convId = conv["id"].string ?? ""
        let questions = conv["questions"].array
        let lines: [DialogueLine] = conv["lines"].array.enumerated().map { i, l in
            DialogueLine(
                id: i, speaker: l["speaker"].string ?? "", role: l["role"].string ?? "",
                textEs: l["text_es"].string ?? "", englishGloss: l["english_gloss"].string ?? "")
        }
        guard !convId.isEmpty, !lines.isEmpty else { return }
        let title = conv["title"].string ?? "Listening conversation"
        let setting = conv["setting"].string ?? ""

        // The two who play it are there with the invitation
        let host = cast.key, guest = Cast.guest(sceneKey, conversation: conv)
        let voiceOf = { (line: DialogueLine) in Cast.voice(line.isNPC ? host : guest) }
        let listening = Listening.forConversation(settings: settings)
        let appeared = !stageVisible
        stage.setDuo(host: host, guest: guest)
        showStage(true)
        mic = .hidden
        liveText = ""
        card = .offer(OfferCard(
            kindLabel: "Listening conversation", title: title, brief: setting,
            goals: ["Listen to the exchange", "Answer \(questions.count) quick question\(questions.count == 1 ? "" : "s")"],
            primaryLabel: "Listen", secondaryLabel: "Not now"))
        guard try await wait() == 1 else {
            stage.endDuo()
            return
        }

        /// Change the card the learner sees, keeping what they changed on it (the transcript toggle).
        func update(_ change: (inout ComprehensionCard) -> Void) {
            guard case .comprehension(var c) = card else { return }
            change(&c)
            card = .comprehension(c)
        }

        // Listening: the whole conversation, again as often as the learner asks
        card = .comprehension(ComprehensionCard(title: title, setting: setting, lines: lines,
                                                 conditions: listening.label(place: Cast.place(sceneKey))))
        roomUp(listening)
        try await leadIn(since: .now, reading: title + " " + setting, appeared: appeared)
        while true {
            roomUp(listening)
            update {
                $0.playbackDone = false
                $0.activeLineIndex = nil
            }
            for (i, line) in lines.enumerated() {
                update { $0.activeLineIndex = i }
                speakerName = line.speaker
                stage.turn(to: line.isNPC ? host : guest)
                await say(line.textEs, rate: listening.rate, voice: voiceOf(line))
                try check()
                if i < lines.count - 1 { try await pause(0.35) }
            }
            await roomDown()
            stage.turn(to: nil)
            speakerName = nil
            update {
                $0.activeLineIndex = nil
                $0.playbackDone = true
            }
            if try await wait() != 2 { break }
        }
        // The questions are a page of their own: the two leave the plate
        stage.endDuo()
        showStage(false)
        guard !questions.isEmpty else {
            _ = try? await API.post("/api/stage/done", ["scene": sceneKey, "stage": "conv:\(convId)"])
            try await refreshLesson()
            return
        }

        // Questions, answered aloud in English
        var correct = 0
        for (qi, q) in questions.enumerated() {
            let qId = q["id"].string ?? ""
            let answer = q["answer_en"].string ?? ""
            let evidenceIndex: Int? = q["evidence_line"].int.flatMap { i -> Int? in lines.indices.contains(i) ? i : nil }
            let evidence: DialogueLine? = evidenceIndex.map { lines[$0] }
            let shownHints: [String] = [evidence?.textEs ?? "", answer].filter { !$0.isEmpty }
            var noteAfterMiss: String?
            var accept = Set((q["accepted_en"].strings + [answer]).map(plain))
            accept.remove("")

            var attempt = 0
            while true {
                update {
                    $0.phase = .question
                    $0.activeLineIndex = nil
                    $0.questionIndex = qi
                    $0.questionTotal = questions.count
                    $0.questionPrompt = q["prompt_en"].string ?? ""
                    $0.evidenceLine = evidenceIndex
                    $0.hints = shownHints
                    $0.stamp = nil
                    $0.said = ""
                    $0.answer = nil
                    $0.evidenceGloss = nil
                    $0.note = noteAfterMiss
                }
                hintLevel = 0
                liveText = ""
                mic = .hidden

                let turn = try await capture(
                    lang: "en", context: ["scene": sceneKey, "item_id": qId],
                    replay: evidence.map { line in { [self] in await say(line.textEs, rate: 0.85, lips: false, voice: voiceOf(line)) } },
                    expect: answer, accept: accept)
                let hinted = hintLevel

                var g: JSON = .obj(["verdict": .str("red"), "reason": .str("error")])
                let gradeBody: [String: Any?] = [
                    "scene": sceneKey, "item": qId, "transcript": turn.text, "onset_ms": turn.onsetMs,
                    "quiet": hinted == 1, "asr_steered": turn.asr["steered"].bool ?? false,
                    "asr_gap": turn.asr["gap"].double, "clip_id": turn.asr["clip_id"].string,
                    "commit_srs": hinted < 2, "task": "comprehension",
                ]
                if !turn.error {
                    do {
                        g = try await API.post("/api/grade", gradeBody)
                    } catch is CancellationError {
                        throw CancellationError()
                    } catch {}
                }
                await record(
                    act, kind: "question", item: q,
                    label: "Question \(qi + 1) of \(questions.count)" + (attempt > 0 ? " · try \(attempt + 1)" : ""),
                    shown: ["prompt": q["prompt_en"].string, "expected": answer, "cue_es": evidence?.textEs, "cue_en": evidence?.englishGloss,
                            "task": "comprehension", "attempt": attempt],
                    turn: turn, hinted: hinted, usedReplay: replayUsed, gradeRequest: turn.error ? nil : gradeBody, grade: g)
                try check()
                mic = .hidden

                let verdict = g["verdict"].string ?? "red"
                let reason = g["reason"].string ?? ""
                if verdict != "red" {
                    correct += 1
                    update {
                        $0.stamp = .right
                        $0.said = turn.text
                        $0.answer = answer
                        $0.evidenceGloss = evidence?.englishGloss
                        $0.note = nil
                    }
                    try await pause(1.5)
                    break
                }

                let unheard = reason == "no_speech" || reason == "error"
                var missNote: String?
                if reason == "error" {
                    missNote = "Could not check that"
                } else if reason == "no_speech" {
                    missNote = "Didn’t catch that"
                } else if reason == "wrong_language" {
                    missNote = "In English"
                }
                let missStamp: Stamp? = unheard ? nil : .missed
                update {
                    $0.stamp = missStamp
                    $0.said = turn.text
                    $0.answer = answer
                    $0.evidenceGloss = evidence?.englishGloss
                    $0.note = missNote
                }
                noteAfterMiss = "Try again"
                if let evidence { await say(evidence.textEs, rate: 0.85, lips: false, voice: voiceOf(evidence)) }
                try check()
                try await pause(1.6)
                attempt += 1
                // One more try, then on to the next question
                if attempt > 1 { break }
            }
        }

        _ = try? await API.post("/api/stage/done", ["scene": sceneKey, "stage": "conv:\(convId)"])
        try check()
        try await refreshLesson()
        try check()
        hintLevel = 0
        update {
            $0.phase = .done
            $0.correct = correct
            $0.questionTotal = questions.count
            $0.stamp = nil
            $0.note = nil
        }
        _ = try await wait()
    }

    /// After giving up: the conversation is recorded as left, what it needed is queued in the feed,
    /// and the learner sees those phrases before going to practise them.
    private func practiseFirst(session: String?, mode: String, stuck: [String]) async throws {
        showStage(true)
        stage.set("idle")
        mic = .hidden
        liveText = ""
        // Local only, so it is quick; if it fails the phrases already queued while stuck still come up
        let res = try? await API.post(
            "/api/roleplay/abandon", ["session": session, "scene": sceneKey, "mode": mode, "stuck": stuck], timeout: 15)
        try check()
        try await refreshLesson()
        try check()

        var needed = (res?["practise"].array ?? []).compactMap { p -> NeededPhrase? in
            guard let id = p["id"].string, let es = p["text_es"].string else { return nil }
            return NeededPhrase(
                id: id, es: capitalised(sayable(es)), en: fill(p["english"].string ?? "") { _ in "…" },
                isNew: p["new"].bool ?? false)
        }
        if res == nil {
            needed = stuck.compactMap { id in
                lesson["chunks"][id]["text_es"].string.map {
                    NeededPhrase(id: id, es: capitalised(sayable($0)), en: fill(lesson["chunks"][id]["english"].string ?? "") { _ in "…" }, isNew: false)
                }
            }
        }
        offerHold = (sceneKey, Set(needed.map(\.id)), 0)
        caption = ""
        card = .practiseFirst(Array(needed.prefix(5)))
        _ = try await wait()
        // The rest of the batch the conversation was in is dropped: the next one is planned with the practice in it
        // (a test lesson has no batches: it goes on to the next type picked)
        if previewing { return }
        queue = []
        batch += 1
    }

    /// Whether the scene's conversation is still waiting after the learner gave up on it. It comes
    /// back once none of the phrases it needed is still queued as a repair drill (at least one batch
    /// later), or after four batches whatever happens.
    private func offerHeld() -> Bool {
        guard var hold = offerHold, hold.scene == sceneKey else { return false }
        hold.batches += 1
        let pending = Set(lesson["micro_drills"].strings)
        if hold.batches > 4 || (hold.batches > 1 && hold.chunks.isDisjoint(with: pending)) {
            offerHold = nil
            return false
        }
        offerHold = hold
        return true
    }
}
