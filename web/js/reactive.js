// Observation for the web app: the stand-in for Swift's @Observable.
//
//   const engine = reactive(new Engine());   // the root may be any object
//   engine.card.status = "right";            // any set, delete or array mutation, at any depth…
//   subscribe(() => rerender());             // …calls every subscriber once, in a microtask
//
// Nested values are wrapped on read when they are arrays, plain objects, or instances of a class
// that declares `static observable = true`. Everything else (Date, Map, Set, typed arrays,
// AudioContext, DOM nodes, promises, other class instances) is handed back as it is, so the
// equivalent of an @ObservationIgnored field needs no marking.
//
// Rules for observable classes: no `#private` fields (they cannot be read through a proxy), and
// a method passed as a callback must keep its receiver: `() => engine.micTapped()`.

const RAW = Symbol("raw");
const proxies = new WeakMap();
const listeners = new Set();
let scheduled = false;

function wrappable(v) {
  if (v === null || typeof v !== "object" || Object.isFrozen(v)) return false;
  if (Array.isArray(v)) return true;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null || v.constructor?.observable === true;
}

/** The object behind a reactive proxy (or the value itself). */
export function raw(v) {
  return (v !== null && typeof v === "object" && v[RAW]) || v;
}

function changed() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    for (const l of [...listeners]) {
      try { l(); } catch (e) { console.error(e); }
    }
  });
}

// Array searches compare by identity: look for the raw value among raw elements.
const SEARCH = ["includes", "indexOf", "lastIndexOf"];

const handler = {
  get(target, key, receiver) {
    if (key === RAW) return target;
    if (Array.isArray(target) && SEARCH.includes(key)) {
      return (...args) => Array.prototype[key].apply(target, args.map(raw));
    }
    const v = Reflect.get(target, key, receiver);
    return wrappable(v) ? wrap(v) : v;
  },
  set(target, key, value, receiver) {
    value = raw(value);
    const had = Object.prototype.hasOwnProperty.call(target, key);
    const old = target[key];
    const ok = Reflect.set(target, key, value, receiver);
    if (!had || old !== value || key === "length") changed();
    return ok;
  },
  deleteProperty(target, key) {
    const had = Object.prototype.hasOwnProperty.call(target, key);
    const ok = Reflect.deleteProperty(target, key);
    if (had) changed();
    return ok;
  },
};

function wrap(target) {
  let p = proxies.get(target);
  if (!p) {
    p = new Proxy(target, handler);
    proxies.set(target, p);
  }
  return p;
}

/** A proxy of `target` whose changes, at any depth, notify the subscribers. */
export function reactive(target) {
  return wrap(raw(target));
}

/** Call `fn` (no arguments) after any reactive change. Returns the function that unsubscribes. */
export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Tell the subscribers something changed that no proxy saw. */
export function touch() {
  changed();
}
