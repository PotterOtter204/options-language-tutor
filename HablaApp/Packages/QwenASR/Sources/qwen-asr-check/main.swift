//
//  qwen-asr-check: load Qwen3-ASR from a directory and run transcribe / transcribePartial on
//  WAV files, printing JSON (for parity checks against app/asr_qwen.py).
//
//  Usage:
//    qwen-asr-check --model <dir> <file.wav> [--expected "line" ...] [--confusable "line" ...]
//                   [--boost "phrase" ...] [--homophone "a|b" ...] [--lang es|en] [--margin 6]
//                   [--lead 0] [--no-boost] [--partial]
//    qwen-asr-check --model <dir> --jobs jobs.json [--out results.json]
//      jobs.json: [{"id", "wav", "mode": "final"|"partial", "expected", "confusables",
//                   "boost_phrases", "homophone_pairs", "margin", "lead", "enable_boost", "lang"}]
//

import Foundation
@_spi(Debug) import QwenASR

// MARK: - lang_lex.py port (only used to fill `foreign_words` like the Python server does)

enum LangLex {
    static let en = """
    the be to of and in that have it for not on with he as you do at this but his by from they we say her she or
    an will my one all would there their what so up out if about who get which go me when make can like time no
    just him know take people into year your good some could them see other than then now look only come its over
    think also back after use two how our work first well way even new want because any these give day most us is
    are was were been being am has had did does doing done said says saying got getting made making went going gone
    goes came coming took taking taken saw seen seeing knew known thought wanted wants gave given
    i i'm i'll i'd i've you're you'll you've he's she's it's we're we'll we've they're they'll they've that's there's
    what's let's don't doesn't didn't can't won't wouldn't couldn't shouldn't isn't aren't wasn't weren't haven't
    hasn't here where why should must might may shall much many more less few little big small great old young long
    short high low right left next last same different every each both either neither own such too very really
    quite pretty still already again always never often sometimes maybe yes yeah yep nope okay ok please thanks
    thank sorry excuse hello hi hey bye goodbye welcome morning afternoon evening night today tomorrow yesterday
    week month hour minute thing things something anything nothing everything someone anyone everyone nobody man
    woman child children boy girl friend family house home room door table chair water food drink coffee tea milk
    sugar bread cheese meat chicken fish rice salad soup wine beer juice ice hot cold warm sweet large size cup
    glass plate bottle bill check card cash money price pay paid change tip here's there another without with
    would like i'd could have want need order get bring take eat drink try help tell ask show give me
    to go for here and of the a an some any this that these those which what who how many much
    one two three four five six seven eight nine ten eleven twelve twenty thirty hundred
    is it its are they do does did can will the there over under before between through during against
    anything else nothing more enough ready sure course problem right away moment wait minute where bathroom
    restroom street number name mine yours his hers ours theirs myself yourself
    she he we they them us our your my their her him
    eat ate eaten drank bring brought buy bought sell sold find found keep kept leave left feel felt put mean
    meant let begin began seem help talk turn start show hear heard play run move live believe hold happen write
    provide sit stand lose add spend grow open walk win offer remember love consider appear wait serve die send
    expect build stay fall cut reach kill remain
    key sierra on off kiss care see k pour four for fora poor door more your war which witch
    """
    static let es = """
    de la que el en y a los se del las un por con no una su para es al lo como más mas pero sus le ya o fue este ha
    sí si porque esta son entre está cuando muy sin sobre ser tiene también me hasta hay donde han quien están
    estado desde todo nos durante estados todos uno les ni contra otros fueron ese eso había ante ellos e esto mí
    mi antes algunos qué unos yo otro otras otra él tanto esa estos mucho quienes nada muchos cual sea poco ella
    estar haber estas estaba estamos algunas algo nosotros tu tú te ti tus ellas nosotras usted ustedes
    soy eres somos sois estoy estás estamos están he has hemos tengo tienes tenemos tienen quiero quieres quiere
    queremos quieren quisiera puedo puedes puede podemos pueden podría voy vas va vamos van hago haces hace
    hacemos hacen digo dices dice decimos dicen doy das da damos dan veo ves ve vemos ven sé sabes sabe sabemos
    saben pongo pone traigo trae vengo viene vienen salgo sale llevo lleva llevar tomo toma tomar como come comer
    bebo bebe beber pido pide pedir necesito necesita necesitar gustaría gusta gustan prefiero prefiere
    hola adiós adios gracias favor por perdón perdon disculpe disculpa permiso buenos buenas días dias tardes
    noches bien mal mucho mucha poco poca grande pequeño pequeña mediano mediana caliente frío fría frio fria
    dulce café cafe té te leche azúcar azucar agua pan queso carne pollo pescado arroz ensalada sopa vino cerveza
    jugo zumo hielo vaso taza plato botella cuenta tarjeta efectivo dinero precio cuánto cuanto cuesta cuestan
    cuánta cuanta cuántos cuantos dónde donde cómo cuándo cuando quién por qué cuál aquí aqui allí alli ahí ahi
    acá aca allá hoy mañana ayer ahora luego después despues antes siempre nunca también tambien tampoco quizás
    uno una dos tres cuatro cinco seis siete ocho nueve diez once doce veinte treinta cien
    señor señora señorita amigo amiga mesa silla casa baño bano calle número numero nombre llamo llama llamas
    puedo servir sirve servirle desea desean algo más nada eso es todo listo lista claro vale bueno buena
    aquí tiene para llevar comer tomar mesa momento un con sin y o pero de del al el la los las lo le les
    otro otra más menos igual mismo misma cada todo toda todos todas este esta estos estas ese esa esos esas
    """

    static func strip(_ w: String) -> String {
        String(String.UnicodeScalarView(w.decomposedStringWithCanonicalMapping.unicodeScalars.filter {
            $0.properties.generalCategory != .nonspacingMark
        }))
    }

    static func words(_ text: String) -> [String] {
        let s = text.lowercased() as NSString
        let re = try! NSRegularExpression(pattern: "[a-záéíóúüñ']+")
        return re.matches(in: s as String, range: NSRange(location: 0, length: s.length)).map { s.substring(with: $0.range) }
    }

    static let lex: [String: Set<String>] = {
        func build(_ t: String) -> Set<String> {
            var out = Set<String>()
            for w in words(t) { out.insert(w); out.insert(strip(w)) }
            return out
        }
        return ["en": build(en), "es": build(es)]
    }()

    static func foreignWords(_ text: String, _ expected: String) -> [String] {
        let other = expected == "es" ? "en" : "es"
        let own = lex[expected] ?? [], alien = lex[other] ?? []
        let esMarks = try! NSRegularExpression(pattern: "[áéíóúüñ¿¡]")
        let enShape = try! NSRegularExpression(pattern: "(^wh|^th|th$|ght|sh|ck|oo|'[a-z]|^kn|wn$|ing$|ould|^w)")
        func has(_ r: NSRegularExpression, _ w: String) -> Bool {
            r.firstMatch(in: w, range: NSRange(location: 0, length: (w as NSString).length)) != nil
        }
        var out: [String] = []
        for w in words(text) {
            let plain = strip(w)
            if own.contains(w) || own.contains(plain) { continue }
            if alien.contains(w) || alien.contains(plain) { out.append(w) }
            else if expected == "en" && has(esMarks, w) { out.append(w) }
            else if expected == "es" && has(enShape, w) { out.append(w) }
        }
        return out
    }
}

// MARK: - CLI

struct Job {
    var id: String
    var wav: String
    var mode = "final"
    var expected: [String]? = nil
    var confusables: [String]? = nil
    var boost: [String]? = nil
    var homophones: [[String]]? = nil
    var margin: Double? = nil
    var lead = 0.0
    var enableBoost = true
    var lang: String? = nil
}

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(2)
}

var args = Array(CommandLine.arguments.dropFirst())
var modelDir: String? = nil
var jobsPath: String? = nil
var outPath: String? = nil
var dumpPath: String? = nil
var concurrencyTest = false
var tokenizePath: String? = nil
var single = Job(id: "cli", wav: "")
var i = 0
func next() -> String { i += 1; guard i < args.count else { fail("missing value for \(args[i - 1])") }; return args[i] }
while i < args.count {
    switch args[i] {
    case "--model": modelDir = next()
    case "--jobs": jobsPath = next()
    case "--out": outPath = next()
    case "--expected": single.expected = (single.expected ?? []) + [next()]
    case "--confusable": single.confusables = (single.confusables ?? []) + [next()]
    case "--boost": single.boost = (single.boost ?? []) + [next()]
    case "--homophone": single.homophones = (single.homophones ?? []) + [next().components(separatedBy: "|")]
    case "--lang": single.lang = next()
    case "--margin": single.margin = Double(next())
    case "--lead": single.lead = Double(next()) ?? 0
    case "--no-boost": single.enableBoost = false
    case "--partial": single.mode = "partial"
    case "--dump": dumpPath = next()
    case "--concurrency-test": concurrencyTest = true
    case "--tokenize": tokenizePath = next()
    default: single.wav = args[i]
    }
    i += 1
}
guard let modelDir else { fail("usage: qwen-asr-check --model <dir> (<file.wav> [options] | --jobs jobs.json)") }

var jobs: [Job] = []
if let jobsPath {
    guard let arr = try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: jobsPath))) as? [[String: Any]] else {
        fail("cannot read \(jobsPath)")
    }
    for (k, d) in arr.enumerated() {
        var j = Job(id: (d["id"] as? String) ?? "\(k)", wav: (d["wav"] as? String) ?? "")
        j.mode = (d["mode"] as? String) ?? "final"
        j.expected = d["expected"] as? [String]
        j.confusables = d["confusables"] as? [String]
        j.boost = d["boost_phrases"] as? [String]
        j.homophones = d["homophone_pairs"] as? [[String]]
        j.margin = d["margin"] as? Double
        j.lead = (d["lead"] as? Double) ?? 0
        j.enableBoost = (d["enable_boost"] as? Bool) ?? true
        j.lang = d["lang"] as? String
        jobs.append(j)
    }
} else {
    guard !single.wav.isEmpty || tokenizePath != nil else { fail("no wav file given") }
    jobs = [single]
}

let asr = QwenSteeredASR(modelDirectory: URL(fileURLWithPath: modelDir), foreignWords: { LangLex.foreignWords($0, $1) })

let sema = DispatchSemaphore(value: 0)
var results: [[String: Any]] = []
var loadInfo: [String: Any] = [:]
Task {
    do {
        let t0 = Date()
        try await asr.load()
        loadInfo = ["load_s": asr.loadSeconds ?? -1, "load_wall_s": Date().timeIntervalSince(t0)]
        FileHandle.standardError.write("loaded in \(asr.loadSeconds ?? -1) s\n".data(using: .utf8)!)
        if let tokenizePath {
            let texts = (try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: tokenizePath)))) as? [String] ?? []
            let r = try await asr.debugTokenize(texts, homophonePairs: single.homophones)
            FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: r, options: [.sortedKeys]))
            exit(0)
        }
        if let dumpPath {
            let info = try await asr.debugDump(wav: try Data(contentsOf: URL(fileURLWithPath: single.wav)), to: URL(fileURLWithPath: dumpPath))
            print(info)
            exit(0)
        }
        for j in jobs {
            let wav = try Data(contentsOf: URL(fileURLWithPath: j.wav))
            let t = Date()
            let r: [String: Any]
            if j.mode == "partial" {
                r = try await asr.transcribePartial(wav: wav, lang: j.lang, expected: j.expected, homophonePairs: j.homophones, margin: j.margin)
            } else {
                r = try await asr.transcribe(
                    wav: wav, expected: j.expected, confusables: j.confusables, boostPhrases: j.boost,
                    homophonePairs: j.homophones, margin: j.margin, lead: j.lead, enableBoost: j.enableBoost, lang: j.lang)
            }
            let wall = Date().timeIntervalSince(t) * 1000
            results.append(["id": j.id, "mode": j.mode, "wall_ms": wall, "result": r])
            FileHandle.standardError.write("\(j.id) [\(j.mode)] \(Int(wall)) ms: \(r["text"] ?? "")\n".data(using: .utf8)!)
        }
        if concurrencyTest {
            // all jobs at once from many tasks: the engine must serialise them and give the
            // same answers; then unload, and transcribe again (lazy reload)
            let t = Date()
            let par = try await withThrowingTaskGroup(of: (Int, String).self) { group -> [Int: String] in
                for (k, j) in jobs.enumerated() {
                    group.addTask {
                        let wav = try Data(contentsOf: URL(fileURLWithPath: j.wav))
                        let r = j.mode == "partial"
                            ? try await asr.transcribePartial(wav: wav, lang: j.lang, expected: j.expected, homophonePairs: j.homophones, margin: j.margin)
                            : try await asr.transcribe(wav: wav, expected: j.expected, confusables: j.confusables, boostPhrases: j.boost,
                                                       homophonePairs: j.homophones, margin: j.margin, lead: j.lead, enableBoost: j.enableBoost, lang: j.lang)
                        return (k, r["text"] as? String ?? "?")
                    }
                }
                var out: [Int: String] = [:]
                for try await (k, text) in group { out[k] = text }
                return out
            }
            let same = (0..<jobs.count).filter { par[$0] == (results[$0]["result"] as? [String: Any])?["text"] as? String }.count
            FileHandle.standardError.write("concurrent: \(same)/\(jobs.count) identical texts in \(Int(Date().timeIntervalSince(t) * 1000)) ms\n".data(using: .utf8)!)
            await asr.unload()
            FileHandle.standardError.write("after unload: isLoaded=\(asr.isLoaded) loadSeconds=\(String(describing: asr.loadSeconds))\n".data(using: .utf8)!)
            if let j = jobs.first {
                let r = try await asr.transcribe(wav: try Data(contentsOf: URL(fileURLWithPath: j.wav)), expected: j.expected, confusables: j.confusables,
                                                 boostPhrases: j.boost, homophonePairs: j.homophones, margin: j.margin, lead: j.lead,
                                                 enableBoost: j.enableBoost, lang: j.lang)
                FileHandle.standardError.write("reloaded (isLoaded=\(asr.isLoaded), \(asr.loadSeconds ?? -1) s): \(r["text"] ?? "")\n".data(using: .utf8)!)
            }
        }
    } catch {
        fail("error: \(error)")
    }
    sema.signal()
}
sema.wait()

let payload: Any = jobsPath == nil ? (results.first?["result"] ?? [:]) : ["load": loadInfo, "results": results]
let data = try! JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
if let outPath {
    try! data.write(to: URL(fileURLWithPath: outPath))
} else {
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}
