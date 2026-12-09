"""Tiny English / Spanish lexicons used to keep ASR hypotheses in the expected language.

Parakeet TDT v3 is multilingual with no language switch, so a learner's accented Spanish can
come back as similar-sounding English words (and the reverse). These word lists let the
recogniser count how many words of a hypothesis belong only to the *other* language and
penalise them. The lists are extended at start-up with every word of the lesson content.
"""

from __future__ import annotations

import re
import unicodedata

_EN = """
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
""".split()

_ES = """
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
""".split()


def _strip_accents(word: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", word) if unicodedata.category(c) != "Mn")


def words_of(text: str) -> list[str]:
    return re.findall(r"[a-záéíóúüñ']+", (text or "").lower())


LEX: dict[str, set[str]] = {"en": set(), "es": set()}


def register(lang: str, texts) -> None:
    """Add every word of `texts` (strings) to the lexicon of `lang` ('en' or 'es')."""
    bucket = LEX[lang]
    for text in texts:
        for w in words_of(text):
            bucket.add(w)
            bucket.add(_strip_accents(w))


register("en", [" ".join(_EN)])
register("es", [" ".join(_ES)])

_ES_MARKS = re.compile(r"[áéíóúüñ¿¡]")
# English spellings that essentially never occur in Spanish words
_EN_SHAPE = re.compile(r"(^wh|^th|th$|ght|sh|ck|oo|'[a-z]|^kn|wn$|ing$|ould|^w)")


def foreign_words(text: str, expected: str) -> list[str]:
    """Words of `text` that belong to the other language than `expected` ('es' or 'en')."""
    other = "en" if expected == "es" else "es"
    own, alien = LEX[expected], LEX[other]
    out = []
    for w in words_of(text):
        plain = _strip_accents(w)
        if w in own or plain in own:
            continue
        if w in alien or plain in alien:
            out.append(w)
        elif expected == "en" and _ES_MARKS.search(w):
            out.append(w)
        elif expected == "es" and _EN_SHAPE.search(w):
            out.append(w)
    return out


def penalty_words(expected: str) -> list[str]:
    """Words of the other language (never valid in `expected`) for decoder down-weighting."""
    other = "en" if expected == "es" else "es"
    own = LEX[expected]
    return sorted(w for w in LEX[other] if w not in own and _strip_accents(w) not in own and len(w) >= 2)
