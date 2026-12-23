import type { AddressInfo } from 'node:net'
import { Db } from '../src/db.js'
import { demoSupplier } from '../src/demo-supplier.js'
import { buildServer } from '../src/server.js'
import type { SupplierProduct } from '../src/suppliers.js'

export const mug = (ref: string, cost: number, stock: number, more: Partial<SupplierProduct> = {}): SupplierProduct => ({
  ref, title: 'Heated mug', description: 'Keeps a drink warm at your desk.', category: 'Desk',
  variants: [{ sku: `${ref}-W`, name: 'White', cost, stock, shipDays: 7 }, { sku: `${ref}-B`, name: 'Black', cost, stock, shipDays: 7 }],
  ...more,
})

/** The shop with two suppliers behind real HTTP, and a clock the test controls. */
export async function world(a: SupplierProduct[] = [mug('A1', 1000, 5)], b: SupplierProduct[] = [mug('B1', 1200, 5)], ratings = [97, 96]) {
  const clock = { now: Date.UTC(2026, 0, 5, 9) }
  const db = new Db()
  const suppliers = await Promise.all([a, b].map(async (products, i) => {
    const s = demoSupplier(`secret-${i}`, products)
    await s.app.listen({ port: 0, host: '127.0.0.1' })
    const id = db.insert('suppliers', {
      name: `Supplier ${i + 1}`, url: `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`, secret: `secret-${i}`, rating: ratings[i]!,
    })
    return { ...s, id }
  }))
  const shop = buildServer(db, { adminPassword: 'right', secret: 's', webhookSecret: 'hook', pricing: { usdToKes: 130, markupPercent: 50 }, now: () => clock.now })
  const [one, two] = suppliers as [(typeof suppliers)[0], (typeof suppliers)[0]]

  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    shop.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
  const customer = { name: 'Amina Test', email: 'amina@example.com', phone: '+254 700 000 001', address: '12 Example Road, Nairobi' }
  const buy = async (items: { variantId: number; quantity: number }[], pay: 'paid' | 'declined' | null = 'paid') => {
    const res = await post('/api/checkout', { ...customer, items })
    if (res.statusCode !== 201) throw new Error(res.json().error)
    const order = res.json() as { number: string; token: string; total: number; payUrl: string }
    const paymentId = order.payUrl.split('id=')[1]!
    if (pay) await shop.sandbox!.finish(paymentId, pay)
    return { ...order, paymentId }
  }
  const lines = () => db.all('SELECT status, cost, offer_id, by_hand FROM order_lines ORDER BY id').map((r) => ({ ...r }))
  const close = async () => { await Promise.all([shop.app.close(), one.app.close(), two.app.close()]); db.close() }
  return { ...shop, db, clock, one, two, post, customer, buy, lines, close }
}
