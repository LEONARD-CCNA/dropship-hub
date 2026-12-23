import type { Db, Row } from './db.js'
import type { Orders } from './orders.js'
import type { PaymentProvider } from './payments.js'
import { Problem } from './problem.js'
import type { PlaceResult, Supplier } from './suppliers.js'

export const MAX_ATTEMPTS = 5
/** Suppliers rated below this are used only when nobody better has the item. */
export const GOOD_RATING = 95
/** 1, 2, 4 and 8 minutes between attempts. */
export const backoff = (attempts: number) => 60_000 * 2 ** (attempts - 1)

/**
 * Moves paid orders along by themselves. Each step reads its work from the database and writes the result back, so it
 * can stop anywhere and carry on after a restart.
 */
export class Fulfilment {
  constructor(
    private readonly db: Db,
    private readonly orders: Orders,
    private readonly payments: PaymentProvider,
    private readonly supplierFor: (id: number) => Supplier,
    private readonly now: () => number = Date.now,
  ) {}

  async tick() {
    this.route()
    await this.place()
    // A refusal puts lines back to waiting, so they are offered to the next supplier straight away.
    for (let i = 0; i < 10 && this.route() > 0; i++) await this.place()
    await this.track()
    await this.sendRefunds()
  }

  /** Picks a supplier for every waiting line, and refunds a line nobody can fill. Returns how many supplier orders it made. */
  route(): number {
    return this.db.atomic(() => {
      let made = 0
      const lines = this.db.all(
        `SELECT l.*, o.number FROM order_lines l JOIN orders o ON o.id = l.order_id
         WHERE l.status = 'waiting' AND l.supplier_order_id IS NULL AND o.status = 'paid' ORDER BY l.id`)
      const groups = new Map<string, Row[]>()
      for (const line of lines) {
        const offer = this.bestOffer(line.variant_id, line.quantity)
        if (!offer) {
          this.#refund(line, `every supplier has run out of ${line.title}`)
          continue
        }
        // Held at once, so the next line can't be promised the same stock.
        this.db.run('UPDATE offers SET stock = stock - ? WHERE id = ?', line.quantity, offer.id)
        this.db.run('UPDATE order_lines SET offer_id = ?, cost = ? WHERE id = ?', offer.id, offer.cost * line.quantity, line.id)
        const group = `${line.order_id}/${offer.supplier_id}`
        groups.set(group, [...(groups.get(group) ?? []), { ...line, supplier_id: offer.supplier_id }])
      }
      for (const group of groups.values()) {
        const [first] = group as [Row]
        const count = this.db.get<{ n: number }>('SELECT COUNT(*) n FROM supplier_orders WHERE order_id = ?', first.order_id)!.n
        const id = this.db.insert('supplier_orders', {
          order_id: first.order_id, supplier_id: first.supplier_id, key: `${first.number}-${count + 1}`, next_try: this.now(),
        })
        for (const line of group) this.db.run('UPDATE order_lines SET supplier_order_id = ? WHERE id = ?', id, line.id)
        made++
      }
      return made
    })
  }

  /** A well-rated supplier first, then the cheapest, then the fastest. */
  bestOffer(variantId: number, quantity: number): Row | undefined {
    return this.db.get(
      `SELECT o.* FROM offers o JOIN suppliers s ON s.id = o.supplier_id WHERE variant_id = ? AND stock >= ?
       ORDER BY s.rating >= ${GOOD_RATING} DESC, cost, ship_days, o.id LIMIT 1`, variantId, quantity)
  }

  /** Sends supplier orders that are due. A failed one is tried again later with the same key, so it can't ship twice. */
  async place() {
    const due = this.db.all("SELECT * FROM supplier_orders WHERE status = 'placing' AND next_try <= ?", this.now())
    await Promise.all(due.map(async (so) => {
      const order = this.db.get('SELECT * FROM orders WHERE id = ?', so.order_id)!
      const lines = this.db.all('SELECT l.quantity, o.sku FROM order_lines l JOIN offers o ON o.id = l.offer_id WHERE l.supplier_order_id = ?', so.id)
      let result: PlaceResult
      try {
        result = await this.supplierFor(so.supplier_id).place({
          key: so.key,
          lines: lines.map((l) => ({ sku: l.sku, quantity: l.quantity })),
          shipTo: { name: order.name, phone: order.phone, address: order.address },
        })
      } catch (e) {
        const attempts = so.attempts + 1
        const stuck = attempts >= MAX_ATTEMPTS
        this.db.run('UPDATE supplier_orders SET attempts = ?, next_try = ?, error = ?, status = ? WHERE id = ?',
          attempts, this.now() + backoff(attempts), e instanceof Error ? e.message : String(e), stuck ? 'stuck' : 'placing', so.id)
        return
      }
      this.db.atomic(() => {
        if (result.ok) {
          this.db.run("UPDATE supplier_orders SET status = 'ordered', ref = ?, error = NULL WHERE id = ?", result.ref, so.id)
          this.db.run("UPDATE order_lines SET status = 'ordered' WHERE supplier_order_id = ?", so.id)
          return
        }
        // The supplier took none of the order. Mark what it has run out of and route every line again.
        this.db.run("UPDATE supplier_orders SET status = 'refused', error = ? WHERE id = ?", `Out of stock: ${result.outOfStock.join(', ')}`, so.id)
        for (const l of this.db.all('SELECT l.id, l.quantity, l.offer_id, o.sku FROM order_lines l JOIN offers o ON o.id = l.offer_id WHERE supplier_order_id = ?', so.id)) {
          if (result.outOfStock.includes(l.sku)) this.db.run('UPDATE offers SET stock = 0 WHERE id = ?', l.offer_id)
          else this.db.run('UPDATE offers SET stock = stock + ? WHERE id = ?', l.quantity, l.offer_id)
          this.db.run('UPDATE order_lines SET supplier_order_id = NULL, offer_id = NULL, cost = NULL WHERE id = ?', l.id)
        }
      })
    }))
  }

  /** Asks suppliers how their open orders are going, and tells the customer when something moved. */
  async track() {
    const open = this.db.all("SELECT s.*, o.number FROM supplier_orders s JOIN orders o ON o.id = s.order_id WHERE s.status IN ('ordered','shipped')")
    await Promise.all(open.map(async (so) => {
      let now
      try {
        now = await this.supplierFor(so.supplier_id).track(so.ref)
      } catch {
        return // the next round asks again
      }
      const steps = ['ordered', 'shipped', 'delivered']
      if (steps.indexOf(now.status) <= steps.indexOf(so.status)) return
      this.db.atomic(() => {
        this.db.run('UPDATE supplier_orders SET status = ?, tracking = ? WHERE id = ?', now.status, now.tracking, so.id)
        this.db.run('UPDATE order_lines SET status = ? WHERE supplier_order_id = ?', now.status, so.id)
        const items = this.db.all<{ title: string }>('SELECT title FROM order_lines WHERE supplier_order_id = ?', so.id).map((l) => l.title).join('; ')
        if (now.status === 'shipped') this.orders.tell(so.order_id, `Part of ${so.number} is on its way`, `${items}. Tracking number: ${now.tracking ?? 'not given'}.`)
        else this.orders.tell(so.order_id, `Part of ${so.number} has arrived`, `${items}. We hope you like it.`)
      })
    }))
  }

  /** Someone looked at a stuck order and wants it tried again. */
  retry(supplierOrderId: number) {
    this.db.atomic(() => {
      const { changes } = this.db.run("UPDATE supplier_orders SET status = 'placing', attempts = 0, next_try = ? WHERE id = ? AND status = 'stuck'", this.now(), supplierOrderId)
      if (!changes) throw new Problem('That order is not stuck.', 409)
      this.db.run('UPDATE order_lines SET by_hand = 1 WHERE supplier_order_id = ?', supplierOrderId)
    })
  }

  /** Someone gave up on a stuck order. Only for one the supplier never confirmed. */
  giveUp(supplierOrderId: number) {
    this.db.atomic(() => {
      const { changes } = this.db.run("UPDATE supplier_orders SET status = 'refused' WHERE id = ? AND status = 'stuck'", supplierOrderId)
      if (!changes) throw new Problem('That order is not stuck.', 409)
      this.db.run('UPDATE order_lines SET by_hand = 1 WHERE supplier_order_id = ?', supplierOrderId)
      for (const line of this.db.all('SELECT l.*, o.number FROM order_lines l JOIN orders o ON o.id = l.order_id WHERE supplier_order_id = ?', supplierOrderId)) {
        this.#refund(line, `the supplier could not take the order for ${line.title}`)
      }
    })
  }

  #refund(line: Row, reason: string) {
    this.db.run("UPDATE order_lines SET status = 'refunded', cost = NULL WHERE id = ?", line.id)
    this.db.insert('refunds', { order_id: line.order_id, line_id: line.id, amount: line.price * line.quantity, reason })
    this.orders.tell(line.order_id, `A refund on ${line.number}`, `We are sorry, ${reason}. We are paying back KES ${(line.price * line.quantity / 100).toLocaleString('en-KE')}.`)
  }

  /** Sends refunds that have been decided. The line's id is the key, so a repeat never pays twice. */
  async sendRefunds() {
    for (const r of this.db.all('SELECT r.*, o.payment_id FROM refunds r JOIN orders o ON o.id = r.order_id WHERE sent = 0')) {
      try {
        await this.payments.refund(r.payment_id, r.amount, `refund-${r.line_id}`)
        this.db.run('UPDATE refunds SET sent = 1 WHERE id = ?', r.id)
      } catch {
        // tried again on the next round
      }
    }
  }
}
