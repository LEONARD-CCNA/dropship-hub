import Fastify from 'fastify'
import { signatureMatches, type SupplierProduct } from './suppliers.js'

export type Mood = 'fine' | 'down'

/**
 * A pretend supplier with a real HTTP API, for the demo and the tests. It keeps its own stock, which can differ from
 * what the shop last saw, and moves an order one step on each time it is asked about.
 */
export function demoSupplier(secret: string, products: SupplierProduct[]) {
  const app = Fastify()
  const orders = new Map<string, { ref: string; asked: number; lines: { sku: string; quantity: number }[] }>()
  const state = { mood: 'fine' as Mood, orders, stock: new Map(products.flatMap((p) => p.variants.map((v) => [v.sku, v.stock] as const))) }

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body))
  app.addHook('preHandler', async (req, reply) => {
    if (!signatureMatches(secret, req.method + req.url + ((req.body as string | undefined) ?? ''), String(req.headers['x-signature'] ?? ''))) {
      return reply.code(401).send({ error: 'bad signature' })
    }
    if (state.mood === 'down') return reply.code(503).send({ error: 'down for maintenance' })
    return undefined
  })
  app.get<{ Params: { ref: string } }>('/products/:ref', async (req, reply) => {
    const p = products.find((x) => x.ref === req.params.ref)
    if (!p) return reply.code(404).send({ error: 'no such product' })
    return { ...p, variants: p.variants.map((v) => ({ ...v, stock: state.stock.get(v.sku) ?? v.stock })) }
  })
  app.post('/orders', async (req, reply) => {
    const order = JSON.parse(req.body as string) as { key: string; lines: { sku: string; quantity: number }[] }
    const seen = orders.get(order.key)
    if (seen) return { ref: seen.ref }
    const outOfStock = order.lines.filter((l) => (state.stock.get(l.sku) ?? 0) < l.quantity).map((l) => l.sku)
    if (outOfStock.length) return reply.code(409).send({ outOfStock })
    for (const l of order.lines) state.stock.set(l.sku, state.stock.get(l.sku)! - l.quantity)
    const ref = `S${String(orders.size + 1).padStart(5, '0')}`
    orders.set(order.key, { ref, asked: 0, lines: order.lines })
    return { ref }
  })
  app.get<{ Params: { ref: string } }>('/orders/:ref', async (req, reply) => {
    const order = [...orders.values()].find((o) => o.ref === req.params.ref)
    if (!order) return reply.code(404).send({ error: 'no such order' })
    order.asked++
    const status = order.asked < 2 ? 'ordered' : order.asked < 4 ? 'shipped' : 'delivered'
    return { status, tracking: status === 'ordered' ? null : `TRK${order.ref}KE` }
  })
  return { app, state }
}
