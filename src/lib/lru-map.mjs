/**
 * Bounded LRU Map backed by JavaScript Map insertion order.
 * Accessing an entry via `get()` promotes it to most-recently-used.
 * Inserting beyond `maxSize` evicts the least-recently-used entry.
 */
export class LruMap extends Map {
  constructor(maxSize = 64) {
    super();
    const n = Math.floor(Number(maxSize));
    if (!Number.isFinite(n) || n < 1) {
      throw new RangeError('LruMap maxSize must be a positive integer');
    }
    this.maxSize = n;
  }

  get(key) {
    if (!super.has(key)) return undefined;
    const value = super.get(key);
    super.delete(key);
    super.set(key, value);
    return value;
  }

  set(key, value) {
    if (super.has(key)) {
      super.delete(key);
    }
    super.set(key, value);
    while (this.size > this.maxSize) {
      const oldestKey = this.keys().next().value;
      super.delete(oldestKey);
    }
    return this;
  }
}
