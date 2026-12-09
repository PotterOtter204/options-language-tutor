// A stand-in for js/API.js in the feed harness: only `plain`, which the feed views use.

/** Lowercase, unaccented, letters and digits only: how two utterances are compared. */
export function plain(text) {
  const folded = String(text ?? "").toLowerCase().normalize("NFD").replace(/\p{M}+/gu, "");
  return folded.split(/[^a-zA-Z0-9]+/).filter((w) => w.length > 0).join(" ");
}
