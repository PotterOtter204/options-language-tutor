// Cohere's tokenizer.json, read in the browser: ids -> text, and text -> ids.

/** { id(token), decode(ids), encode(text) } from the parsed tokenizer.json. */
export function makeTokenizer(json) {
  const vocab = [];
  for (const [tok, id] of Object.entries(json.model.vocab)) vocab[id] = tok;
  const ids = {}, special = new Set();
  for (const a of json.added_tokens) { ids[a.content] = a.id; vocab[a.id] = a.content; if (a.special) special.add(a.id); }
  const id = (t) => { if (ids[t] === undefined) throw new Error(`unknown token ${t}`); return ids[t]; };
  const enc = new TextEncoder();
  const decode = (tokens) => {
    const bytes = [];
    for (const t of tokens) {
      if (special.has(t)) continue;
      const piece = vocab[t] ?? "";
      const m = /^<0x([0-9A-Fa-f]{2})>$/.exec(piece);
      if (m) bytes.push(parseInt(m[1], 16));
      else for (const b of enc.encode(piece.replaceAll("▁", " "))) bytes.push(b);
    }
    const text = new TextDecoder().decode(new Uint8Array(bytes));
    return text.startsWith(" ") ? text.slice(1) : text;
  };
  return { id, decode, encode: makeEncoder(json) };
}

// Text -> token ids with Cohere's tokenizer.json: SentencePiece-style BPE over the whole line
// (normaliser: NFKC, then "▁" prepended and spaces replaced by "▁"), with byte fallback.
export function makeEncoder(json) {
  const vocab = json.model.vocab;
  const ranks = new Map();
  json.model.merges.forEach((m, i) => {
    const [a, b] = Array.isArray(m) ? m : m.split(" ");
    ranks.set(a + "\u0000" + b, i);
  });
  const utf8 = new TextEncoder();
  return (text) => {
    const sym = Array.from("▁" + text.normalize("NFKC").replaceAll(" ", "▁"));
    for (;;) {
      let best = -1, bestRank = Infinity;
      for (let i = 0; i < sym.length - 1; i++) {
        const r = ranks.get(sym[i] + "\u0000" + sym[i + 1]);
        if (r !== undefined && r < bestRank) { bestRank = r; best = i; }
      }
      if (best < 0) break;
      sym.splice(best, 2, sym[best] + sym[best + 1]);
    }
    const ids = [];
    for (const t of sym) {
      if (vocab[t] !== undefined) ids.push(vocab[t]);
      else for (const b of utf8.encode(t)) ids.push(vocab[`<0x${b.toString(16).toUpperCase().padStart(2, "0")}>`]);
    }
    return ids;
  };
}
