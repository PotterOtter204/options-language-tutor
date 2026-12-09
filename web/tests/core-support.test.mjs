// Reference values generated from the Python originals in app/ (written in, so the test needs no Python).
import { test } from "node:test";
import assert from "node:assert/strict";

const close = (a, b) => a === b || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)));
function near(actual, expected, msg) {
  const ok = (a, b) => Array.isArray(b) ? Array.isArray(a) && a.length === b.length && a.every((x, i) => ok(x, b[i]))
    : b !== null && typeof b === "object" ? a !== null && typeof a === "object" && Object.keys(b).every((k) => ok(a[k], b[k])) && Object.keys(a).length === Object.keys(b).length
    : close(a, b);
  assert.ok(ok(actual, expected), `${msg ?? ""}\n  actual:   ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(expected)}`);
}
import { Py, PyOrdered, LocalAPIError } from "../js/local/LocalSupport.js";
import { LangLex } from "../js/local/LangLex.js";
import { VoiceBank, LocalSHA1 } from "../js/local/VoiceBank.js";
import { LessonText } from "../js/local/Scene.js";
import { existsSync } from "node:fs";

const LEX = [["Quiero un café con leche, please","es",["please"]],["Quiero un café con leche, please","en",["quiero","un","café","con","leche"]],["I would like the bill","es",["i","would","like","the","bill"]],["I would like the bill","en",[]],["¿Dónde está el baño?","es",[]],["¿Dónde está el baño?","en",["dónde","está","el","baño"]],["the menu por favor thanks","es",["the","thanks"]],["the menu por favor thanks","en",["por","favor"]],["Gracias, que tengas buen día","es",[]],["Gracias, que tengas buen día","en",["gracias","que","día"]],["señor, I'm thinking about it","es",["i'm","thinking","about","it"]],["señor, I'm thinking about it","en",["señor"]],["knight shoulder brought","es",["knight","shoulder","brought"]],["knight shoulder brought","en",[]],["whisky cocktail","es",["whisky","cocktail"]],["whisky cocktail","en",[]],["jamón ibérico y pan tumaca","es",[]],["jamón ibérico y pan tumaca","en",["jamón","ibérico","y","pan"]],["okay vale bueno","es",["okay"]],["okay vale bueno","en",["vale","bueno"]],["ñoqui","es",[]],["ñoqui","en",["ñoqui"]],["I don't know the word","es",["i","don't","know","the","word"]],["I don't know the word","en",[]],["Hola. Buenos días.","es",[]],["Hola. Buenos días.","en",["hola","buenos","días"]]];
const WORDS_OF = [["Quiero un café con leche, please",["quiero","un","café","con","leche","please"]],["I would like the bill",["i","would","like","the","bill"]],["¿Dónde está el baño?",["dónde","está","el","baño"]],["the menu por favor thanks",["the","menu","por","favor","thanks"]],["Gracias, que tengas buen día",["gracias","que","tengas","buen","día"]],["señor, I'm thinking about it",["señor","i'm","thinking","about","it"]],["knight shoulder brought",["knight","shoulder","brought"]],["whisky cocktail",["whisky","cocktail"]],["jamón ibérico y pan tumaca",["jamón","ibérico","y","pan","tumaca"]],["okay vale bueno",["okay","vale","bueno"]],["ñoqui",["ñoqui"]],["I don't know the word",["i","don't","know","the","word"]],["Hola. Buenos días.",["hola","buenos","días"]],["L'Hôpital Ça va? ÁÉÍ ü",["l'h","pital","a","va","áéí","ü"]],["x",["x"]]];
const PENALTY = {"es":[430,["about","add","after","afternoon","again","against","all","already","also","always","am","an","and","another","any"],["wouldn't","write","yeah","year","yep","yes","yesterday","you","you'll","you're","you've","young","your","yours","yourself"]],"en":[347,["aca","acá","adios","adiós","agua","ahi","ahora","ahí","al","algo","algunas","algunos","alla","alli","allá"],["ve","veinte","vemos","ven","vengo","veo","ves","viene","vienen","vino","voy","ya","yo","zumo","él"]]};
const NORM = [["Hola.","hola"],["  Hola,\tbuenos días   señor ","hola buenos dias senor"],["Un café, ¿por favor?","un cafe por favor"],["Mmm... uh, dos cafés y 3 tostadas, 007 no, 100","dos cafes y 3 tostadas 007 no 100"],["ÑANDÚ Über Ça","nandu uber ca"],["um eh   hmm",""],["",""],["a bc​d","a b c d"],["emoji 🍽️ ☕ x","emoji x"],["it's \"quoted\" \\ back\nnew","it s quoted back new"]];
const COLLAPSE = [["Hola.","Hola.","Hola."],["  Hola,\tbuenos días   señor ","Hola, buenos días señor","Hola,"],["Un café, ¿por favor?","Un café, ¿por favor?","Un ca"],["Mmm... uh, dos cafés y 3 tostadas, 007 no, 100","Mmm... uh, dos cafés y 3 tostadas, 007 no, 100","Mmm.."],["ÑANDÚ Über Ça","ÑANDÚ Über Ça","ÑANDÚ"],["um eh   hmm","um eh hmm","um eh"],["","",""],["a bc​d","a b c​d","a b c"],["emoji 🍽️ ☕ x","emoji 🍽️ ☕ x","emoji"],["it's \"quoted\" \\ back\nnew","it's \"quoted\" \\ back new","it's "]];
const REPR = [["Hola.","'Hola.'"],["Un café, ¿por favor?","'Un café, ¿por favor?'"],["Mmm... uh, dos cafés y 3 tostadas, 007 no, 100","'Mmm... uh, dos cafés y 3 tostadas, 007 no, 100'"],["ÑANDÚ Über Ça","'ÑANDÚ Über Ça'"],["um eh   hmm","'um eh   hmm'"],["","''"],["emoji 🍽️ ☕ x","'emoji 🍽️ ☕ x'"],["it's \"quoted\" \\ back\nnew","'it\\'s \"quoted\" \\\\ back\\nnew'"],["a'b","\"a'b\""],["a'b\"c","'a\\'b\"c'"],["\u0001","'\\x01\\x7f'"]];
const ROUND = [[0.125,0,0],[0.125,1,0.1],[0.125,2,0.12],[0.125,3,0.125],[0.125,4,0.125],[0.375,0,0],[0.375,1,0.4],[0.375,2,0.38],[0.375,3,0.375],[0.375,4,0.375],[2.675,0,3],[2.675,1,2.7],[2.675,2,2.67],[2.675,3,2.675],[2.675,4,2.675],[1.005,0,1],[1.005,1,1],[1.005,2,1],[1.005,3,1.005],[1.005,4,1.005],[-0.125,0,0],[-0.125,1,-0.1],[-0.125,2,-0.12],[-0.125,3,-0.125],[-0.125,4,-0.125],[0.5,0,0],[0.5,1,0.5],[0.5,2,0.5],[0.5,3,0.5],[0.5,4,0.5],[1.5,0,2],[1.5,1,1.5],[1.5,2,1.5],[1.5,3,1.5],[1.5,4,1.5],[2.5,0,2],[2.5,1,2.5],[2.5,2,2.5],[2.5,3,2.5],[2.5,4,2.5],[-2.5,0,-2],[-2.5,1,-2.5],[-2.5,2,-2.5],[-2.5,3,-2.5],[-2.5,4,-2.5],[123.456789,0,123],[123.456789,1,123.5],[123.456789,2,123.46],[123.456789,3,123.457],[123.456789,4,123.4568],[1e-7,0,0],[1e-7,1,0],[1e-7,2,0],[1e-7,3,0],[1e-7,4,0],[0.30000000000000004,0,0],[0.30000000000000004,1,0.3],[0.30000000000000004,2,0.3],[0.30000000000000004,3,0.3],[0.30000000000000004,4,0.3],[1700000000.1234567,0,1700000000],[1700000000.1234567,1,1700000000.1],[1700000000.1234567,2,1700000000.12],[1700000000.1234567,3,1700000000.123],[1700000000.1234567,4,1700000000.1235],[33.3333333,0,33],[33.3333333,1,33.3],[33.3333333,2,33.33],[33.3333333,3,33.333],[33.3333333,4,33.3333],[7,0,7],[7,1,7],[7,2,7],[7,3,7],[7,4,7]];
const ROUND_INT = [[0.125,0],[0.375,0],[2.675,3],[1.005,1],[-0.125,0],[0.5,0],[1.5,2],[2.5,2],[-2.5,-2],[123.456789,123],[1e-7,0],[0.30000000000000004,0],[1700000000.1234567,1700000000],[33.3333333,33],[7,7],[0.49999999999999994,0],[-0.5,0],[3.5,4]];
const DUMPS = [[{"b":[1,2.5,null,true,"xé\n\u0001"],"a":{"z":0.00001,"y":10000000000000000,"x":123456789.125,"w":0.0001}},"{\"a\": {\"w\": 0.0001, \"x\": 123456789.125, \"y\": 1e+16, \"z\": 1e-05}, \"b\": [1, 2.5, null, true, \"xé\\n\\u0001\"]}"],[[1.5e+300,0.1],"[1.5e+300, 0.1]"],["ñ\"\\","\"ñ\\\"\\\\\""]];
const TTS = [["Hola.","Aoede","7e2559e2a349a94bcc84efeeca360b68476e6032"],["Hola.","Puck","2afb09385fd41a2c4a313888c9c508ac888d1346"],["  Hola,\tbuenos días   señor ","Aoede","b877662651583eee7b21fd21cd4ca1e2e6b63a6f"],["  Hola,\tbuenos días   señor ","Puck","25610d34efcab650b6ac836bd9732d0cbca727c2"],["Un café, ¿por favor?","Aoede","8183e4dbb8c4ad401ab0179a9129dbb4b074b3bb"],["Un café, ¿por favor?","Puck","fdb370fec86e6b89ce8f72840ae461347d937304"],["Mmm... uh, dos cafés y 3 tostadas, 007 no, 100","Aoede","e3c7217e9bf69001a7ada16509d555cb239a845b"],["Mmm... uh, dos cafés y 3 tostadas, 007 no, 100","Puck","a286bfdc9efb4bf67b497885c61cc08b64f06c75"],["ÑANDÚ Über Ça","Aoede","80e0543e711d9129eb50451f2ab7efd82fa6a1f6"],["ÑANDÚ Über Ça","Puck","1c8f2b612fae6649b21a2b9325477625ec68c50c"],["um eh   hmm","Aoede","31ea045f762ddc15359b33091aaba701d2b15f01"],["um eh   hmm","Puck","6ae07e85a619dd9967933581c571a14b92a73d99"],["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx yz","Aoede","f3c6d2067f76dd77455672a8f9fcd17f30a27119"],["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx yz","Puck","20996fd78fcecec91833c89424dd8dbeb36cecdf"]];

test("Python text semantics: split/join, s[:n], repr", () => {
  for (const [s, x, y] of COLLAPSE) {
    assert.equal(Py.collapseSpaces(s), x);
    assert.equal(Py.prefix(Py.collapseSpaces(s), 5), y);
  }
  for (const [s, x] of REPR) assert.equal(Py.repr(s), x);
  assert.equal(Py.prefix("🍽️☕ab", 3), "🍽️☕");
  assert.equal(LocalAPIError.missing("x").message, "missing or unknown: 'x'");
  assert.equal(LocalAPIError.missing("x").status, 400);
});

test("round() and round(x, n) are Python's", () => {
  for (const [v, n, x] of ROUND) assert.ok(Py.round(v, n) === x, `round(${v}, ${n})`);
  assert.ok(Object.is(Py.round(-0.125, 0), -0));
  for (const [v, x] of ROUND_INT) assert.equal(Py.roundInt(v), x, `round(${v})`);
});

test("json.dumps(ensure_ascii=False, sorted keys)", () => {
  for (const [v, x] of DUMPS) assert.equal(Py.dumps(v), x);
  assert.equal(Py.dumps(-0.0), "-0.0");
  assert.equal(Py.dumps(7), "7");
  assert.equal(Py.dumps(new PyOrdered([["b", 1], ["a", [true, null]]])), '{"b": 1, "a": [true, null]}');
});

test("value helpers", () => {
  assert.equal(Py.truthy(0), false);
  assert.equal(Py.truthy([]), false);
  assert.equal(Py.truthy({}), false);
  assert.equal(Py.truthy("0"), true);
  assert.equal(Py.number(true), 1);
  assert.equal(Py.number("3"), null);
  assert.equal(Py.int(-2.7), -2);
  assert.equal(Py.bool(1), null);
  assert.equal(Py.parseInt(" -1_000 "), -1000);
  assert.equal(Py.parseInt("1__0"), null);
  assert.equal(Py.parseInt("99999999999999999999"), null);
  assert.deepEqual(Py.head([1, 2, 3], -1), [1, 2]);
  assert.deepEqual(Py.head([1, 2, 3], -5), []);
  assert.equal(Py.isDigits("012"), true);
  assert.equal(Py.decodeFragment("nope"), null);
  assert.equal(Py.localTime("%Y-%m-%d %H:%M:%S", 0).length, 19);
});

test("norm and numbers match server.py", () => {
  for (const [s, x] of NORM) assert.equal(LessonText.norm(s), x, JSON.stringify(s));
  assert.deepEqual(LessonText.numbersIn("dos cafes y 3 tostadas 007 100 uno"), [2, 3, 7]);
  assert.deepEqual(LessonText.splitSlots("Un {SIZE} con {MILK}, gracias"), ["Un ", "SIZE", " con ", "MILK", ", gracias"]);
  assert.equal(LessonText.fuzzyPhrasePresent("con leche de avena", "quiero con lece de avena"), true);
  assert.equal(LessonText.fuzzyPhrasePresent("un te", "un to"), false);
});

test("lexicon checks match lang_lex.py", () => {
  const lex = new LangLex();
  for (const [t, e, x] of LEX) assert.deepEqual(lex.foreignWords(t, e), x, `${t} (${e})`);
  for (const [t, x] of WORDS_OF) assert.deepEqual(LangLex.wordsOf(t), x);
  for (const lang of ["es", "en"]) {
    const p = lex.penaltyWords(lang);
    const [n, first, last] = PENALTY[lang];
    assert.equal(p.length, n);
    assert.deepEqual(p.slice(0, 15), first);
    assert.deepEqual(p.slice(-15), last);
  }
  assert.ok(LangLex.shared instanceof LangLex);
  assert.deepEqual(lex.foreignWordsClosure("the coffee", "es"), lex.foreignWords("the coffee", "es"));
});

test("SHA-1 and voice keys match tts.py and the bundled files", () => {
  assert.equal(LocalSHA1.hex(new Uint8Array(0)), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
  assert.equal(LocalSHA1.hex(new TextEncoder().encode("abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
  assert.equal(LocalSHA1.hex(new TextEncoder().encode("a".repeat(56))), "c2db330f6083854c99d4b5bfb6e8f29f201be699");
  for (const [s, v, x] of TTS) assert.equal(VoiceBank.key(s, v), x, `${s} ${v}`);
  assert.equal(VoiceBank.key("Hola.", "Aoede"), "7e2559e2a349a94bcc84efeeca360b68476e6032");
  assert.equal(VoiceBank.key("   "), null);
  assert.equal(VoiceBank.legacyKey(""), null);
  const voiceDir = new URL("../assets/voice/", import.meta.url).pathname;
  assert.ok(existsSync(voiceDir + VoiceBank.key("Hola.") + ".m4a"));
});

test("VoiceBank.voice probes keys in order and remembers misses", async () => {
  const seen = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seen.push(url);
    const hit = url.endsWith(VoiceBank.key("Hola.") + ".m4a");
    return { ok: hit, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  };
  try {
    const bank = new VoiceBank("http://test/voice/");
    const buf = await bank.voice("Hola.", "Puck");
    assert.equal(new Uint8Array(buf).length, 3);
    assert.deepEqual(seen, [`http://test/voice/${VoiceBank.key("Hola.", "Puck")}.m4a`, `http://test/voice/${VoiceBank.key("Hola.")}.m4a`]);
    seen.length = 0;
    assert.equal(await bank.voice("Nunca dicho."), null);
    assert.equal(seen.length, 2);
    seen.length = 0;
    assert.equal(await bank.voice("Nunca dicho."), null);
    assert.equal(seen.length, 0, "misses are not probed twice");
    assert.equal(await new VoiceBank(null).voice("Hola."), null);
    assert.equal(await new VoiceBank("assets/voice/").voice("Hola."), null, "relative base under Node");
  } finally {
    globalThis.fetch = saved;
  }
});
