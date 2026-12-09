import { useEffect, useState } from "../../vendor/preact-htm.js";
import { subscribe } from "../reactive.js";

/** Re-render the calling component after any reactive change (see reactive.js). The root
 *  component calls this once; everything under it re-renders with it. */
export function useReactive() {
  const [, bump] = useState(0);
  useEffect(() => subscribe(() => bump((n) => n + 1)), []);
}
