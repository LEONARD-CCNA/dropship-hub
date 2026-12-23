import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { z } from 'zod'
import { Catalogue, type Pricing } from './catalogue.js'
import type { Db } from './db.js'
import { Fulfilment } from './fulfilment.js'
import { metrics } from './metrics.js'
import { checkoutInput, Orders } from './orders.js'
import { SandboxPayments, type PaymentProvider } from './payments.js'
import { Problem } from './problem.js'
import { HttpSupplier, SupplierDown, type Supplier } from './suppliers.js'

export interface Config {
  adminPassword: string
  secret: string // signs admin sessions
  webhookSecret: string
  pricing: Pricing
  payments?: PaymentProvider // left out, the sandbox is used
  now?: () => number
}

const SESSION_HOURS = 12

export function buildServer(db: Db, config: Config) {
  const now = config.now ?? Date.now
  const app = Fastify({ bodyLimit: 64 * 1024 })
  const supplierFor = (id: number): Supplier => {
    const s = db.get('SELECT * FROM suppliers WHERE id = ?', id)
    if (!s) throw new Problem('There is no such supplier.', 404)
    return new HttpSupplier(s.url, s.secret)
  }
  const sandbox = config.payments ? null : new SandboxPayments(config.webhookSecret, async (body, signature) => {
    await app.inject({ method: 'POST', url: '/webhooks/payments', headers: { 'content-type': 'application/json', 'x-signature': signature }, body })
  })
  const payments = config.payments ?? sandbox!
  const catalogue = new Catalogue(db, supplierFor, config.pricing, now)
  const orders = new Orders(db, payments, config.webhookSecret, now)
  const fulfilment = new Fulfilment(db, orders, payments, supplierFor, now)

  // The raw text is kept, because a webhook's signature covers the exact bytes that were sent.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body))
  const read = <T>(shape: z.ZodType<T>, body: unknown): T => {
    let data: unknown
    try { data = JSON.parse(String(body)) } catch { throw new Problem('Send JSON.', 400) }
    const parsed = shape.safeParse(data)
    if (!parsed.success) throw new Problem(parsed.error.issues[0]?.message ?? 'That request is not valid.')
    return parsed.data
  }

  app.addHook('onSend', async (_req, reply) => {
    reply.header('content-security-policy', "default-src 'self'; frame-ancestors 'none'")
    reply.header('x-content-type-options', 'nosniff')
    reply.header('referrer-policy', 'no-referrer') // an order's private link must not leak to another site
  })
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof Problem) return reply.code(err.status).send({ error: err.message })
    if (err instanceof SupplierDown) return reply.code(502).send({ error: err.message })
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message })
    console.error(req.method, req.url, err)
    return reply.code(500).send({ error: 'Something went wrong on our side.' })
  })
  app.register(fastifyStatic, { root: fileURLToPath(new URL('../public', import.meta.url)) })

  // The shop
  app.get('/api/products', async () => catalogue.list())
  app.post('/api/checkout', async (req, reply) => reply.code(201).send(await orders.checkout(read(checkoutInput, req.body))))
  app.get<{ Params: { number: string }; Querystring: { token?: string } }>('/api/orders/:number', async (req) => orders.status(req.params.number, req.query.token ?? ''))
  app.post('/webhooks/payments', async (req) => ({ result: orders.paymentWebhook(String(req.body ?? ''), String(req.headers['x-signature'] ?? '')) }))

  if (sandbox) {
    app.get<{ Params: { id: string } }>('/sandbox/payments/:id', async (req) => {
      const p = sandbox.payments.get(req.params.id)
      if (!p) throw new Problem('There is no such payment.', 404)
      return { number: p.number, amount: p.amount, state: p.state }
    })
    app.post<{ Params: { id: string } }>('/sandbox/payments/:id', async (req) => {
      const { result } = read(z.object({ result: z.enum(['paid', 'declined']) }), req.body)
      if (!(await sandbox.finish(req.params.id, result))) throw new Problem('That payment is already finished.', 409)
      return { ok: true }
    })
  }

  // The back office
  const sessionFor = (expires: number) => `${expires}.${createHmac('sha256', config.secret).update(String(expires)).digest('hex')}`
  const same = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
  const signedIn = (req: FastifyRequest) => {
    const cookie = /(?:^|; )session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? ''
    const expires = Number(cookie.split('.')[0])
    return expires > now() && same(cookie, sessionFor(expires))
  }
  const failures = new Map<string, { count: number; until: number }>()
  const setCookie = (reply: FastifyReply, value: string, seconds: number) =>
    reply.header('set-cookie', `session=${value}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${seconds}`)

  app.post('/api/admin/login', async (req, reply) => {
    const f = failures.get(req.ip)
    if (f && f.count >= 5 && f.until > now()) throw new Problem('Too many wrong passwords. Try again in 15 minutes.', 429)
    if (!same(read(z.object({ password: z.string() }), req.body).password, config.adminPassword)) {
      failures.set(req.ip, { count: (f && f.until > now() ? f.count : 0) + 1, until: now() + 15 * 60_000 })
      throw new Problem('Wrong password.', 401)
    }
    failures.delete(req.ip)
    setCookie(reply, sessionFor(now() + SESSION_HOURS * 3_600_000), SESSION_HOURS * 3600)
    return { ok: true }
  })
  app.register(async (admin) => {
    admin.addHook('onRequest', async (req) => {
      if (!signedIn(req)) throw new Problem('Sign in first.', 401)
    })
    admin.get('/metrics', async () => metrics(db, config.pricing.usdToKes))
    admin.get('/suppliers', async () => db.all('SELECT id, name, rating FROM suppliers ORDER BY name'))
    admin.post('/import', async (req, reply) => {
      const input = read(z.object({ supplierId: z.number().int(), ref: z.string().trim().min(1, 'Give the product reference.'), into: z.number().int().optional() }), req.body)
      return reply.code(201).send(await catalogue.importProduct(input.supplierId, input.ref, input.into))
    })
    admin.post('/sync', async () => catalogue.sync())
    admin.post('/tick', async () => {
      await fulfilment.tick()
      return { ok: true }
    })
    admin.post<{ Params: { id: string } }>('/stuck/:id/retry', async (req) => {
      fulfilment.retry(Number(req.params.id))
      await fulfilment.tick()
      return { ok: true }
    })
    admin.post<{ Params: { id: string } }>('/stuck/:id/refund', async (req) => {
      fulfilment.giveUp(Number(req.params.id))
      await fulfilment.sendRefunds()
      return { ok: true }
    })
  }, { prefix: '/api/admin' })

  return { app, catalogue, orders, fulfilment, sandbox }
}
