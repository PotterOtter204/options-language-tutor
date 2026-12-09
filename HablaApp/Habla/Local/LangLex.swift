import Foundation

// Port of app/lang_lex.py: tiny English / Spanish lexicons that keep ASR hypotheses in the expected
// language. The recognisers get `foreignWords` as a closure; the lists are extended at start-up
// with every word of the lesson content (see `SceneLibrary.registerLexicons`).

final class LangLex: @unchecked Sendable {
    static let shared = LangLex()

    private let lock = NSLock()
    private var lex: [String: Set<String>] = ["en": [], "es": []]

    init() {
        register("en", [LangLex.baseEN])
        register("es", [LangLex.baseES])
    }

    /// The closure the speech recognisers take: words of `text` that belong to the other language.
    var foreignWordsClosure: (String, String) -> [String] { { [self] text, lang in foreignWords(text, lang) } }

    private static let lettersAllowed: Set<Unicode.Scalar> = Set("abcdefghijklmnopqrstuvwxyzáéíóúüñ'".unicodeScalars)

    /// re.findall(r"[a-záéíóúüñ']+", text.lower())
    static func wordsOf(_ text: String?) -> [String] {
        var out: [String] = []
        var cur = String.UnicodeScalarView()
        for u in (text ?? "").lowercased().unicodeScalars {
            if lettersAllowed.contains(u) {
                cur.append(u)
            } else if !cur.isEmpty {
                out.append(String(cur))
                cur = String.UnicodeScalarView()
            }
        }
        if !cur.isEmpty { out.append(String(cur)) }
        return out
    }

    static func stripAccents(_ word: String) -> String {
        var v = String.UnicodeScalarView()
        for u in word.decomposedStringWithCanonicalMapping.unicodeScalars where u.properties.generalCategory != .nonspacingMark {
            v.append(u)
        }
        return String(v)
    }

    /// Add every word of `texts` to the lexicon of `lang` ("en" or "es").
    func register(_ lang: String, _ texts: [String]) {
        var words: [String] = []
        for t in texts {
            for w in LangLex.wordsOf(t) {
                words.append(w)
                words.append(LangLex.stripAccents(w))
            }
        }
        lock.lock()
        defer { lock.unlock() }
        guard lex[lang] != nil else { return }
        lex[lang]!.formUnion(words)
    }

    func words(_ lang: String) -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return lex[lang] ?? []
    }

    private static let esMarks: Set<Unicode.Scalar> = Set("áéíóúüñ¿¡".unicodeScalars)
    private static let enShape = try! NSRegularExpression(pattern: "(^wh|^th|th$|ght|sh|ck|oo|'[a-z]|^kn|wn$|ing$|ould|^w)")

    private static func looksEnglish(_ w: String) -> Bool {
        enShape.firstMatch(in: w, range: NSRange(w.startIndex..., in: w)) != nil
    }

    /// Words of `text` that belong to the other language than `expected` ("es" or "en").
    func foreignWords(_ text: String, _ expected: String) -> [String] {
        let other = expected == "es" ? "en" : "es"
        lock.lock()
        let own = lex[expected] ?? []
        let alien = lex[other] ?? []
        lock.unlock()
        var out: [String] = []
        for w in LangLex.wordsOf(text) {
            let plain = LangLex.stripAccents(w)
            if own.contains(w) || own.contains(plain) { continue }
            if alien.contains(w) || alien.contains(plain) {
                out.append(w)
            } else if expected == "en" && w.unicodeScalars.contains(where: { LangLex.esMarks.contains($0) }) {
                out.append(w)
            } else if expected == "es" && LangLex.looksEnglish(w) {
                out.append(w)
            }
        }
        return out
    }

    /// Words of the other language (never valid in `expected`) for decoder down-weighting.
    func penaltyWords(_ expected: String) -> [String] {
        let other = expected == "es" ? "en" : "es"
        lock.lock()
        let own = lex[expected] ?? []
        let alien = lex[other] ?? []
        lock.unlock()
        return alien.filter { !own.contains($0) && !own.contains(LangLex.stripAccents($0)) && $0.unicodeScalars.count >= 2 }
            .sorted { Array($0.unicodeScalars.map(\.value)).lexicographicallyPrecedes($1.unicodeScalars.map(\.value)) }
    }

    private static let baseEN = """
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

    private static let baseES = """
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
}
