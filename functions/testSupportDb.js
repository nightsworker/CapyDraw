"use strict";

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

class MemoryRef {
  constructor(db, path = []) {
    this.db = db;
    this.path = path;
  }

  child(path) {
    return new MemoryRef(this.db, [...this.path, ...String(path).split("/").filter(Boolean)]);
  }

  value() {
    return this.path.reduce((value, key) => value && value[key], this.db.value);
  }

  write(value) {
    if (!this.path.length) {
      this.db.value = clone(value);
      return;
    }
    let parent = this.db.value;
    if (!parent || typeof parent !== "object") parent = this.db.value = {};
    for (const key of this.path.slice(0, -1)) {
      if (!parent[key] || typeof parent[key] !== "object") parent[key] = {};
      parent = parent[key];
    }
    parent[this.path.at(-1)] = clone(value);
  }

  async get() {
    return {val: () => clone(this.value())};
  }

  async set(value) {
    this.write(value);
  }

  async update(values) {
    for (const [key, value] of Object.entries(values)) this.child(key).write(value);
  }

  async transaction(update) {
    const key = this.path.join("/") || "/";
    const previous = this.db.queues.get(key) || Promise.resolve();
    const operation = previous.then(() => {
      const next = update(clone(this.value()));
      if (next === undefined) {
        return {committed: false, snapshot: {val: () => clone(this.value())}};
      }
      this.write(next);
      return {committed: true, snapshot: {val: () => clone(this.value())}};
    });
    this.db.queues.set(key, operation.catch(() => {}));
    return operation;
  }
}

class MemoryDb {
  constructor(value = {}) {
    this.value = clone(value);
    this.queues = new Map();
  }

  ref(path) {
    return new MemoryRef(this, String(path || "").split("/").filter(Boolean));
  }
}

module.exports = {MemoryDb, clone};
