// A Web Storage (localStorage) in memory, with switches for the failures real
// browsers have: a full quota and storage that throws on every access.
export function memoryStorage({ full = false, broken = false } = {}) {
  const items = new Map();
  const guard = () => {
    if (broken) throw new DOMException("storage disabled", "SecurityError");
  };
  return {
    items,
    get length() {
      guard();
      return items.size;
    },
    key(index) {
      guard();
      return [...items.keys()][index] ?? null;
    },
    getItem(key) {
      guard();
      return items.has(key) ? items.get(key) : null;
    },
    setItem(key, value) {
      guard();
      if (full) throw new DOMException("quota", "QuotaExceededError");
      items.set(key, String(value));
    },
    removeItem(key) {
      guard();
      items.delete(key);
    },
  };
}
