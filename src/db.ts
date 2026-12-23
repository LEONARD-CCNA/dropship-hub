import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

const SCHEMA = `
CREATE TABLE suppliers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL, secret TEXT NOT NULL,
  rating INTEGER NOT NULL -- percent of past orders that went well
);
CREATE TABLE products (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL,
  live INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE variants (
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id), name TEXT NOT NULL,
  price INTEGER NOT NULL CHECK (price > 0), -- what the customer pays, in KES cents
  UNIQUE (product_id, name)
);
-- One variant can come from several suppliers. Routing picks between their offers.
CREATE TABLE offers (
  id INTEGER PRIMARY KEY, variant_id INTEGER NOT NULL REFERENCES variants(id), supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  sku TEXT NOT NULL, product_ref TEXT NOT NULL, cost INTEGER NOT NULL, stock INTEGER NOT NULL, ship_days INTEGER NOT NULL,
  synced_at INTEGER NOT NULL, UNIQUE (supplier_id, sku)
);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY, number TEXT NOT NULL UNIQUE, token TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL,
  phone TEXT NOT NULL, address TEXT NOT NULL, total INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'awaiting payment' CHECK (status IN ('awaiting payment','paid','cancelled')),
  payment_id TEXT UNIQUE, fee INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, paid_at INTEGER
);
CREATE TABLE supplier_orders (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  key TEXT NOT NULL UNIQUE, ref TEXT, tracking TEXT,
  status TEXT NOT NULL DEFAULT 'placing' CHECK (status IN ('placing','ordered','shipped','delivered','refused','stuck')),
  attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL, error TEXT
);
CREATE TABLE order_lines (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), variant_id INTEGER NOT NULL REFERENCES variants(id),
  title TEXT NOT NULL, quantity INTEGER NOT NULL CHECK (quantity > 0), price INTEGER NOT NULL,
  cost INTEGER, offer_id INTEGER REFERENCES offers(id), supplier_order_id INTEGER REFERENCES supplier_orders(id),
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','ordered','shipped','delivered','refunded')),
  by_hand INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE refunds (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), line_id INTEGER NOT NULL UNIQUE REFERENCES order_lines(id),
  amount INTEGER NOT NULL, reason TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE payment_events (id TEXT PRIMARY KEY, order_id INTEGER, type TEXT NOT NULL, amount INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE TABLE messages (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), subject TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0);
CREATE INDEX lines_by_order ON order_lines(order_id);
CREATE INDEX offers_by_variant ON offers(variant_id);
`

export type Row = Record<string, any>

export class Db {
  readonly #db: DatabaseSync
  #depth = 0

  constructor(path = ':memory:') {
    this.#db = new DatabaseSync(path)
    this.#db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
    if (path !== ':memory:') this.#db.exec('PRAGMA journal_mode = WAL')
    if (!this.get("SELECT 1 FROM sqlite_master WHERE name = 'orders'")) this.#db.exec(SCHEMA)
  }

  all<T = Row>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.#db.prepare(sql).all(...args) as T[]
  }

  get<T = Row>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.#db.prepare(sql).get(...args) as T | undefined
  }

  run(sql: string, ...args: SQLInputValue[]): { id: number; changes: number } {
    const r = this.#db.prepare(sql).run(...args)
    return { id: Number(r.lastInsertRowid), changes: Number(r.changes) }
  }

  insert(table: string, row: Record<string, SQLInputValue>): number {
    const cols = Object.keys(row)
    return this.run(`INSERT INTO ${table} (${cols}) VALUES (${cols.map(() => '?')})`, ...Object.values(row)).id
  }

  /** Everything inside is saved, or none of it. The work must not wait for anything outside the database. */
  atomic<T>(work: () => T): T {
    if (this.#depth > 0) return work()
    this.#db.exec('BEGIN IMMEDIATE')
    this.#depth++
    try {
      const result = work()
      this.#db.exec('COMMIT')
      return result
    } catch (e) {
      this.#db.exec('ROLLBACK')
      throw e
    } finally {
      this.#depth--
    }
  }

  close() {
    this.#db.close()
  }
}
