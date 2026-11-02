// Tiny in-memory cache for read-heavy screens. Everything here only changes
// when metrics are recalculated (nightly sync or a settings save), so a single
// version number invalidates it all.
let version = 0;
const store = new Map<string, { version: number; value: unknown }>();

export function bumpCacheVersion() {
  version++;
  store.clear();
}

export async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = store.get(key);
  if (hit && hit.version === version) return hit.value as T;
  const v = version; // a recompute finishing mid-load must not stamp old data as current
  const value = await load();
  if (v === version) store.set(key, { version: v, value });
  return value;
}
