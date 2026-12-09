// Tiny English / Spanish lexicons that keep ASR hypotheses in the expected language. The
// recognisers get `foreignWords` as a closure; the lists are extended at start-up with every word
// of the lesson content (see `SceneLibrary.registerLexicons`).

const LETTERS = new Set("abcdefghijklmnopqrstuvwxyzáéíóúüñ'");
const ES_MARKS = new Set("áéíóúüñ¿¡");
const EN_SHAPE = /(^wh|^th|th$|ght|sh|ck|oo|'[a-z]|^kn|wn$|ing$|ould|^w)/;

// Lexicographic order of the code points of two strings.
function codePointCompare(a, b) {
  const x = [...a], y = [...b];
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

export class LangLex {
  constructor() {
    this.lex = { en: new Set(), es: new Set() };
    this.register("en", [LangLex.baseEN]);
    this.register("es", [LangLex.baseES]);
  }

  /** The closure the speech recognisers take: words of `text` that belong to the other language. */
  get foreignWordsClosure() {
    return (text, lang) => this.foreignWords(text, lang);
  }

  /** re.findall(r"[a-záéíóúüñ']+", text.lower()) */
  static wordsOf(text) {
    const out = [];
    let cur = "";
    for (const ch of (text ?? "").toLowerCase()) {
      if (LETTERS.has(ch)) {
        cur += ch;
      } else if (cur) {
        out.push(cur);
        cur = "";
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  static stripAccents(word) {
    return word.normalize("NFD").replace(/\p{Mn}/gu, "");
  }

  /** Add every word of `texts` to the lexicon of `lang` ("en" or "es"). */
  register(lang, texts) {
    const words = [];
    for (const t of texts) {
      for (const w of LangLex.wordsOf(t)) {
        words.push(w);
        words.push(LangLex.stripAccents(w));
      }
    }
    const set = this.lex[lang];
    if (!(set instanceof Set)) return;
    for (const w of words) set.add(w);
  }

  /** A copy of the lexicon of `lang`. */
  words(lang) {
    const set = this.lex[lang];
    return set instanceof Set ? new Set(set) : new Set();
  }

  static looksEnglish(w) {
    return EN_SHAPE.test(w);
  }

  /** Words of `text` that belong to the other language than `expected` ("es" or "en"). */
  foreignWords(text, expected) {
    const other = expected === "es" ? "en" : "es";
    const own = this.lex[expected] ?? new Set();
    const alien = this.lex[other] ?? new Set();
    const out = [];
    for (const w of LangLex.wordsOf(text)) {
      const plain = LangLex.stripAccents(w);
      if (own.has(w) || own.has(plain)) continue;
      if (alien.has(w) || alien.has(plain)) {
        out.push(w);
      } else if (expected === "en" && [...w].some((c) => ES_MARKS.has(c))) {
        out.push(w);
      } else if (expected === "es" && LangLex.looksEnglish(w)) {
        out.push(w);
      }
    }
    return out;
  }

  /** Words of the other language (never valid in `expected`) for decoder down-weighting. */
  penaltyWords(expected) {
    const other = expected === "es" ? "en" : "es";
    const own = this.lex[expected] ?? new Set();
    const alien = this.lex[other] ?? new Set();
    return [...alien].filter((w) => !own.has(w) && !own.has(LangLex.stripAccents(w)) && [...w].length >= 2)
      .sort(codePointCompare);
  }
}

LangLex.baseEN = `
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
`;

LangLex.baseES = `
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
`;

LangLex.shared = new LangLex();
