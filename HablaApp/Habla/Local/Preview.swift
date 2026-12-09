import Foundation

/// The test lesson: one entry of a chosen question type, lifted straight from a scene's content and
/// shaped the way the feed would send it, with none of the feed's planning (what is due, what has
/// been introduced, what fits the budget). `/api/preview` serves these; the app plays them against a
/// scratch copy of the learner's progress (`LocalAPI.scratchCopy`).
enum Preview {
    struct Kind {
        let key: String
        let label: String
        let note: String
    }

    /// Every question type the feed has, in the order a lesson meets them.
    static let kinds: [Kind] = [
        Kind(key: "intro", label: "New phrase", note: "See, hear, say"),
        Kind(key: "intro_listen", label: "New phrase · to recognise", note: "See and hear"),
        Kind(key: "translate", label: "Recall", note: "Say it in Spanish"),
        Kind(key: "listen", label: "Listen", note: "Say what it means"),
        Kind(key: "reply", label: "Reply", note: "Answer in Spanish"),
        Kind(key: "hear_check", label: "Listening clip", note: "One clip · several questions in English"),
        Kind(key: "assemble", label: "Assemble", note: "Rung 1 · say your plan"),
        Kind(key: "pivot", label: "Pivot", note: "Rung 1 · two beats, one detail flips"),
        Kind(key: "state_reply", label: "State reply", note: "Rung 2 · answer from your plan"),
        Kind(key: "stance_react", label: "Stance react", note: "Rung 2 · react to a complication"),
        Kind(key: "answer_and_steer", label: "Answer and steer", note: "Rung 2 · answer, then ask"),
        Kind(key: "comprehension", label: "Listening conversation", note: "Two characters talk"),
        Kind(key: "exchange", label: "Exchange", note: "Rung 3 · a few scripted turns, as practice"),
        Kind(key: "mini_roleplay", label: "Mini role-play", note: "Scripted · lesson capstone"),
        Kind(key: "micro_exchange", label: "Micro-exchange", note: "Rung 3 · 2–3 turns · needs cloud"),
        Kind(key: "roleplay", label: "Role-play", note: "Open · needs cloud"),
        Kind(key: "mission", label: "Mission", note: "With a brief · needs cloud"),
    ]

    /// One activity of type `key` from `sc`, a different one each time where the scene has several;
    /// nil if the scene has nothing of that type.
    static func sample(_ key: String, _ sc: LessonScene) -> [String: Any]? {
        switch key {
        case "intro", "intro_listen":
            let speak = key == "intro"
            let pool = sc.recipeChunks.compactMap { sc.metas[$0] }.filter { $0.speakable == speak && !$0.startsFamiliar }
            // A phrase with nothing to fill in shows the card as it usually looks
            guard let m = (pool.filter { $0.slots.isEmpty }.randomElement() ?? pool.randomElement()) else { return nil }
            var act: [String: Any] = ["type": "intro", "chunk_ids": [m.id], "reason": "Test lesson"]
            if !m.slots.isEmpty {
                var phrase = m.text, english = m.english
                for slot in m.slots {
                    let first = sc.slotFirst[slot]
                    phrase = phrase.replacingOccurrences(of: "{\(slot)}", with: first?.es ?? "…")
                    english = english.replacingOccurrences(of: "{\(slot)}", with: first?.en ?? "…")
                }
                act["phrase"] = phrase
                act["english"] = english
            }
            if !speak { act["listen_only"] = true }
            return act

        case "translate", "listen":
            let speak = key == "translate"
            let pool = sc.recipes.filter { $0.speak == speak }
            // A whole line rather than a single word, when the scene has one
            guard let r = (pool.filter { $0.chunks.count >= 2 }.randomElement() ?? pool.randomElement()),
                  var item = try? sc.getItemVariant(r.itemId, r.variantId)
            else { return nil }
            item["schedule_reason"] = "Test lesson"
            return ["type": key, "item": item, "reason": "Test lesson"]

        case "reply":
            guard let (itemId, cue) = sc.replyCues.randomElement(), var item = try? sc.getItemVariant(itemId) else { return nil }
            item["schedule_reason"] = "Test lesson"
            return ["type": "reply", "item": item, "cue": cue, "reason": "Test lesson"]

        case "hear_check", "assemble", "pivot", "state_reply", "stance_react", "answer_and_steer":
            let ofType = sc.tapItems.filter { Pacing.tapType($0) == key }
            // A clip with several questions about it, where the scene has one
            let several = ofType.filter { !Py.array($0["followups"]).isEmpty }
            guard var item = (several.isEmpty ? ofType : several).randomElement() else { return nil }
            item["schedule_reason"] = "Test lesson"
            var act: [String: Any] = ["type": key, "item": item, "reason": "Test lesson"]
            if LessonScene.isCoupled(item) {
                act["load_c"] = 0
                act["budget_c"] = Pacing.defaultBudget
            }
            return act

        case "micro_exchange":
            guard let mx = sc.microExchangeOrder.randomElement().flatMap({ sc.microExchanges[$0] }) else { return nil }
            return ["type": "micro_exchange", "micro_exchange": mx, "lesson_id": mx["lesson_id"] ?? NSNull(), "reason": "Test lesson"]

        case "comprehension":
            guard let conv = sc.comprehensionOrder.randomElement().flatMap({ sc.comprehension[$0] }) else { return nil }
            return ["type": "comprehension", "conversation": conv, "reason": "Test lesson"]

        case "exchange":
            guard let rail = sc.exchangeOrder.randomElement().flatMap({ sc.exchanges[$0] }) else { return nil }
            return ["type": "mini_roleplay", "mini_roleplay": rail, "practice": true, "reason": "Test lesson"]

        case "mini_roleplay":
            guard let rail = sc.miniRoleplayOrder.randomElement().flatMap({ sc.miniRoleplays[$0] }) else { return nil }
            return ["type": "mini_roleplay", "mini_roleplay": rail, "reason": "Test lesson"]

        case "roleplay":
            return ["type": "roleplay", "mode": "full", "reason": "Test lesson"]

        case "mission":
            guard let mission = sc.missions.randomElement() else { return nil }
            return ["type": "roleplay", "mode": "full", "mission": mission, "reason": "Test lesson"]

        default:
            return nil
        }
    }
}
