import Foundation

// The seams between the three on-device parts of Habla. Keep this file stable: the local
// scheduler (`LocalAPI`), the speech recognisers (`ASRHub`) and the cloud client (`Cloud`)
// are written against it independently.
//
//   Engine ──API.get/post("/api/…")──▶ LocalAPI ──┬──▶ RecognizerHub   (on-device ASR)
//                                                  ├──▶ CloudService    (grading judge, roleplay router)
//                                                  └──▶ SQLite store, FSRS, feed (on device)
//
// Every payload is plain Foundation JSON ([String: Any], [Any], String, Double/Int, Bool, NSNull),
// shaped exactly like the Python server's responses (app/server.py), so the views need no changes.

/// Recogniser options, the same fields `/api/transcribe` took on the Python server.
struct ASROptions {
    var expected: [String]? = nil
    var confusables: [String]? = nil
    var boostPhrases: [String]? = nil
    /// Pairs of spellings that sound alike, e.g. [["haya", "halla"]].
    var homophonePairs: [[String]]? = nil
    /// The user-facing dial (0 = off, 6 = balanced, 20 = very lenient). Nil = the engine default.
    var margin: Double? = nil
    var lead: Double = 0
    var enableBoost: Bool = true
    /// "es" | "en" | nil
    var lang: String? = nil
}

/// The on-device recognisers ("qwen" = Qwen3-ASR 0.6B, the default; "lfm" = LFM3-Omni 2B).
/// Exactly one model is loaded at a time.
protocol RecognizerHub: AnyObject, Sendable {
    /// Key of the active engine.
    var activeKey: String { get }
    /// Same shape as the Python `ASR_ENGINE.status()`:
    /// {"engine","model","status": unloaded|loading|ready|error|downloading, "error","load_s","default_margin",
    ///  "key","label","available":[{"key","label","installed"}], "progress"?: 0...1 while downloading}
    func status() -> [String: Any]
    /// Make `key` the active engine: unload the current model first, then start loading (and,
    /// if needed, downloading) the new one in the background. Throws for an unknown key.
    func switchTo(_ key: String) throws
    /// Start loading the active engine in the background (no-op when ready or loading).
    func preload()
    /// `wav`: 16 kHz mono 16-bit WAV bytes. Result keys as the Python engines return them:
    /// text, free_text, steered, matched_kind, gap, margin, ms, audio_s, onset_ms, words, model, …
    /// plus "engine": activeKey.
    func transcribe(_ wav: Data, _ options: ASROptions) async throws -> [String: Any]
    /// Live partial: {"text","free_text","steered","ms"}. Uses lang, expected, homophonePairs, margin.
    func transcribePartial(_ wav: Data, _ options: ASROptions) async throws -> [String: Any]
}

/// The Habla cloud service (Cloud Run): only the calls that need the OpenRouter key.
/// It is stateless apart from live conversations, and never sees the learner's progress.
///
/// POST /v1/grade
///   in:  {"scene","item","variant_id"?,"transcript"}
///        "item" may also be a mini-roleplay turn ("cafe:rail:l1:t1", kind "prod", graded against its
///        target_es/accepted_es) or a comprehension question ("cafe:conv:l1:q1", kind "comp_q",
///        answered in English and judged against the conversation and its accepted_en).
///        The phone grades an exact match with an accepted answer itself, and grades these synthetic
///        items locally (LocalAPI.localGrade) when a cloud that predates them rejects them.
///   out: grade_drill's result without "fsrs_updates": {"verdict": green|yellow|red, "reason",
///        "partial","exact","same_meaning","right_lang","grammar","meaning":{code:{"p","pass","description"}},
///        "failed":[code],"expected_chunks":[id],"alternate_chunks":[id],"target","ms","cost","cached"}
///        "item" may also be a TAP item (CONTRACT §2.1: "cafe:tap:…", or a pivot's ":b2" beat). A hear
///        check (kind "comp_q") is graded like a comprehension question about its own clip. A coupled
///        item ("coupled": true / "stimulus_check") adds
///        {"coupled": true, "addressed_stimulus": {"pass","choice","p","expected"},
///         "comp_verdict": green|red, "prod_verdict": green|yellow|red, "comp_chunks":[id], "comp_codes":[code]}
///        and a red verdict whose stimulus was not addressed has reason "comprehension_mismatch".
///        The app's "/api/grade" also takes "used_replay": Bool and "hinted": Int (both stay on the
///        phone): "c" is only credited for an unaided first listen.
///
/// POST /v1/roleplay/start
///   in:  {"scene","mode": mini|full|testout, "comp_mastery": {chunk_id: 0...100},
///         "pacing": {"listen": {chunk_id: cost}, "speak": {chunk_id: cost}, "budget_listen", "budget_speak",
///                    "untouched": [chunk_id], "complication_ok": Bool, "listen_factor", "talk_factor", "join"},
///         "mission"?: {"id","lesson_id","title","brief","goal_hints":[String],
///                      "complication": always|never|auto, "focus_slots":[slot], "state_card"?},
///         "micro_exchange"?: {"id","lesson_id","title","brief","state_card","complication","focus_slots",
///                             "initial_blackboard","required_chunks","cue_chunks"},  (CONTRACT §2.2)
///         "micro_exchange_id"?: String,
///         "initial_blackboard"?: {slot: value}}  (merged onto the blackboard before the opening beat,
///                                               so a micro-exchange can start mid-scene)
///        With "pacing" the character prefers the fullest line the learner can follow within budget
///        (each "untouched" chunk in a line makes it four times less likely),
///        suggestions are the easiest line to say, and the out-of-stock turn only happens if it fits.
///        With "mission" the complication is forced on/off ("auto" = as before), the goals are kept to
///        "focus_slots" (when any of them can be said), and the mission is echoed back.
///   out: {"session","mode","npc","suggestions","goal_checks","active_expected_count","finished": false,
///         "mission"?, "steering": {"expected","confusables","boost_phrases","homophone_pairs"}}
///
/// POST /v1/roleplay/step
///   in:  {"session","transcript","rung"}
///   out: {"status","npc","fallback","finished","suggestions","goal_checks","learner_chunks",
///         "debug": {...}, "steering": {...},
///         "credit": {"routed": Bool, "picked": String, "scene": String, "mode": String,
///                    "learner_chunks":[id], "learner_codes":[code],
///                    "prev_npc_chunks":[id], "prev_npc_codes":[code], "prev_tip_chunks":[id],
///                    "finished": Bool, "testout_chunks":[id], "testout_codes":[code]}}
///   The phone applies every FSRS / micro-drill / stage update itself from "credit", exactly as
///   app/server.py `roleplay_step` did (same ratings, load weights and rung rules).
///   An unknown or expired session answers HTTP 410 {"error": "..."}.
protocol CloudService: AnyObject, Sendable {
    func post(_ path: String, _ body: [String: Any]) async throws -> [String: Any]
}

/// What the app's `API` calls into. Paths and query/body fields are the Python server's.
protocol LocalBackend: AnyObject {
    func get(_ path: String, _ query: [String: String]) async throws -> Any
    func post(_ path: String, _ body: [String: Any]) async throws -> Any
    /// Bundled voice for a line (see `VoiceBank`), nil when the line was never rendered.
    func voice(_ text: String) -> Data?
    /// The same in a named voice ("Aoede" default, "Puck" second speaker); nil = the default.
    func voice(_ text: String, voice: String?) -> Data?
}

extension LocalBackend {
    func voice(_ text: String, voice: String?) -> Data? { self.voice(text) }
}
