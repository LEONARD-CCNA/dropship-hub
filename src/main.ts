import { randomBytes } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { Db } from './db.js'
import { addDemoSuppliers, HARBOUR, LAKESIDE } from './demo.js'
import { demoSupplier } from './demo-supplier.js'
import { buildServer } from './server.js'

const demo = process.argv.includes('--demo')
const env = (name: string, inDemo: string) => {
  const value = process.env[name] ?? (demo ? inDemo : undefined)
  if (!value) {
    console.error(`Set ${name} first, or run the demo with: npm run demo`)
    process.exit(1)
  }
  return value
}
const port = Number(process.env.PORT ?? 3000)
const path = process.env.DB_PATH ?? (demo ? 'demo.db' : 'shop.db')
if (demo) for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) rmSync(f)

const db = new Db(path)
const { app, catalogue, fulfilment } = buildServer(db, {
  adminPassword: env('ADMIN_PASSWORD', 'demo-password'),
  secret: env('SESSION_SECRET', randomBytes(32).toString('hex')),
  webhookSecret: env('WEBHOOK_SECRET', randomBytes(32).toString('hex')),
  pricing: { usdToKes: Number(process.env.USD_TO_KES ?? 130), markupPercent: Number(process.env.MARKUP_PERCENT ?? 45) },
})

if (demo) {
  const [a, b] = await Promise.all([LAKESIDE, HARBOUR].map(async (products) => {
    const secret = randomBytes(16).toString('hex')
    const supplier = demoSupplier(secret, products)
    await supplier.app.listen({ port: 0, host: '127.0.0.1' })
    return { url: `http://127.0.0.1:${(supplier.app.server.address() as AddressInfo).port}`, secret }
  }))
  const ids = addDemoSuppliers(db, a!, b!)
  const ours: Record<string, number> = {}
  for (const p of LAKESIDE) ours[p.ref] = (await catalogue.importProduct(ids.lakeside, p.ref)).productId
  await catalogue.importProduct(ids.harbour, 'H-778', ours['L-EAR1'])
  await catalogue.importProduct(ids.harbour, 'H-102', ours['L-PWR1'])
  await catalogue.importProduct(ids.harbour, 'H-311')
}

await app.listen({ port, host: process.env.HOST ?? '127.0.0.1' })
console.log(`Shop: http://localhost:${port}   Back office: http://localhost:${port}/admin.html${demo ? '   (password: demo-password)' : ''}`)

// One round at a time: the next is set only when the last has finished.
const every = (ms: number, work: () => Promise<unknown>) => {
  const round = () => setTimeout(() => work().catch((e) => console.error(e)).finally(round), ms).unref()
  round()
}
every(demo ? 3000 : 30_000, () => fulfilment.tick())
every(15 * 60_000, () => catalogue.sync())
