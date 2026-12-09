// Readers for loose JSON, with the meaning of the Swift `JSON` accessors (API.swift):
// `j["x"].string ?? ""` becomes `str(j?.x) ?? ""`. Each returns undefined (or an empty
// collection) when the value is missing or of another type.

export const exists = (v) => v !== null && v !== undefined;
export const str = (v) => (typeof v === "string" ? v : undefined);
/** `.double` */
export const num = (v) => (typeof v === "number" && !Number.isNaN(v) ? v : undefined);
/** `.int`: a number, truncated */
export const int = (v) => (typeof v === "number" && !Number.isNaN(v) ? Math.trunc(v) : undefined);
/** `.bool`: a boolean, or a number that is not 0 */
export const bool = (v) => (typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : undefined);
/** `.array` */
export const arr = (v) => (Array.isArray(v) ? v : []);
/** `.strings` */
export const strs = (v) => arr(v).filter((x) => typeof x === "string");
/** `.dict` */
export const dict = (v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : {});
