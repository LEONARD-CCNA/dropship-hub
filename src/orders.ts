import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Db, Row } from './db.js'
import type { PaymentProvider } from './payments.js'
import { Problem } from './problem.js'
import { signatureMatches } from './suppliers.js'

export const checkoutInput = z.object({
  name: z.string().trim().min(2, 'Give your name.').max(100),
  email: z.email('Give a valid email address.'),
  phone: z.string().trim().regex(/^\+?[0-9 ]{9,16}$/, 'Give a valid phone number.'),
  address: z.string().trim().min(8, 'Give a full delivery address.').max(300),
  items: z.array(z.object({ variantId: z.number().int(), quantity: z.number().int().min(1).max(20) })).min(1, 'The cart is empty.').max(30),
})

const paymentEvent = z.object({ id: z.string().min(1), paymentId: z.string(), type: z.enum(['paid', 'declined']), amount: z.number().int() })

/** What payment providers commonly charge: 2.9% of the payment. */
export const paymentFee = (amount: number) => Math.round((amount * 29) / 1000)

export class Orders {
  constructor(
    private readonly db: Db,
    private readonly payments: PaymentProvider,
    private readonly webhookSecret: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** Prices always come from the catalogue, never from the browser. */
  async checkout(input: z.infer<typeof checkoutInput>) {
    const wanted = new Map<number, number>()
    for (const i of input.items) wanted.set(i.variantId, (wanted.get(i.variantId) ?? 0) + i.quantity)
    const order = this.db.atomic(() => {
      const lines = [...wanted].map(([id, quantity]) => {
        const v = this.db.get(
          `SELECT v.*, p.title, (SELECT MAX(stock) FROM offers o WHERE o.variant_id = v.id) stock
           FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = ? AND p.live = 1`, id)
        if (!v) throw new Problem('Something in the cart is no longer sold.', 409)
        const title = `${v.title}, ${v.name}`
        if ((v.stock ?? 0) < quantity) throw new Problem(v.stock ? `Only ${v.stock} of ${title} left.` : `${title} has sold out.`, 409)
        return { variant_id: id, title, quantity, price: v.price as number }
      })
      const total = lines.reduce((sum, l) => sum + l.price * l.quantity, 0)
      const token = randomBytes(16).toString('hex')
      const { items: _, ...customer } = input
      const id = this.db.insert('orders', { number: randomBytes(8).toString('hex'), token, ...customer, total, created_at: this.now() })
      const number = `DH-${String(1000 + id)}`
      this.db.run('UPDATE orders SET number = ? WHERE id = ?', number, id)
      for (const l of lines) this.db.insert('order_lines', { order_id: id, ...l })
      return { id, number, token, total }
    })
    const { paymentId, url } = await this.payments.start({ number: order.number, amount: order.total })
    this.db.run('UPDATE orders SET payment_id = ? WHERE id = ?', paymentId, order.id)
    return { number: order.number, token: order.token, total: order.total, payUrl: url }
  }

  /**
   * A webhook from the payment provider. It is trusted only if its signature is right, handled once however often it
   * is sent, and an order counts as paid only when the full amount arrived.
   */
  paymentWebhook(body: string, signature: string): 'handled' | 'repeat' {
    if (!signatureMatches(this.webhookSecret, body, signature)) throw new Problem('Bad signature.', 401)
    let raw: unknown
    try { raw = JSON.parse(body) } catch { throw new Problem('Not JSON.', 400) }
    const parsed = paymentEvent.safeParse(raw)
    if (!parsed.success) throw new Problem('Unknown event.', 400)
    const event = parsed.data
    return this.db.atomic(() => {
      if (this.db.get('SELECT 1 FROM payment_events WHERE id = ?', event.id)) return 'repeat'
      const order = this.db.get('SELECT * FROM orders WHERE payment_id = ?', event.paymentId)
      if (!order) throw new Problem('No order has this payment.', 404)
      this.db.insert('payment_events', { id: event.id, order_id: order.id, type: event.type, amount: event.amount, at: this.now() })
      if (order.status !== 'awaiting payment') return 'handled'
      if (event.type === 'declined') {
        this.db.run("UPDATE orders SET status = 'cancelled' WHERE id = ?", order.id)
        this.tell(order.id, `Payment for ${order.number} did not go through`, 'Nothing was charged. You can place the order again whenever you like.')
      } else if (event.amount === order.total) {
        this.db.run("UPDATE orders SET status = 'paid', paid_at = ?, fee = ? WHERE id = ?", this.now(), paymentFee(event.amount), order.id)
        this.tell(order.id, `We have your order ${order.number}`, 'Thank you. We are sending it to our suppliers now and will write again when it ships.')
      } // any other amount stays unpaid, and shows in the dashboard's payment events
      return 'handled'
    })
  }

  /** What a customer sees with the private link to their order. */
  status(number: string, token: string): { number: string; total: number; status: string; created_at: number; lines: Row[]; messages: Row[] } {
    const order = this.db.get('SELECT * FROM orders WHERE number = ?', number)
    if (!order || order.token !== token) throw new Problem('There is no such order.', 404)
    return { number: order.number, total: order.total, status: order.status, created_at: order.created_at, ...this.details(order.id) }
  }

  details(orderId: number) {
    return {
      lines: this.db.all(
        `SELECT l.title, l.quantity, l.price, l.status, s.tracking FROM order_lines l LEFT JOIN supplier_orders s ON s.id = l.supplier_order_id
         WHERE l.order_id = ? ORDER BY l.id`, orderId),
      messages: this.db.all('SELECT subject, body, at FROM messages WHERE order_id = ? ORDER BY id', orderId),
    }
  }

  tell(orderId: number, subject: string, body: string) {
    this.db.insert('messages', { order_id: orderId, subject, body, at: this.now() })
  }
}
