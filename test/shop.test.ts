import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sellingPrice } from '../src/catalogue.js'
import { backoff, MAX_ATTEMPTS } from '../src/fulfilment.js'
import { metrics } from '../src/metrics.js'
import { paymentFee } from '../src/orders.js'
import { sign } from '../src/suppliers.js'
import { mug, world } from './world.js'

test('prices are marked up and rounded up to ten shillings', () => {
  assert.equal(sellingPrice(1000, { usdToKes: 130, markupPercent: 50 }), 195_000)
  assert.equal(sellingPrice(1001, { usdToKes: 130, markupPercent: 50 }), 196_000)
  assert.equal(paymentFee(195_000), 5655)
})

test('imports', async (t) => {
  const w = await world([mug('A1', 1000, 5), mug('BAD', 1000, 5, { description: '' }), mug('TWIN', 1000, 5, { variants: [{ sku: '1', name: 'Red', cost: 1, stock: 1, shipDays: 1 }, { sku: '2', name: 'red', cost: 1, stock: 1, shipDays: 1 }] })])
  t.after(w.close)

  await t.test('a complete product goes on sale with its variants', async () => {
    assert.deepEqual(await w.catalogue.importProduct(w.one.id, 'A1'), { productId: 1, variants: 2 })
    assert.deepEqual(w.catalogue.list()[0]!.variants.map((v) => [v.name, v.price, v.stock]), [['White', 195_000, 5], ['Black', 195_000, 5]])
  })
  await t.test('an incomplete or repeated product is refused, with the reason', async () => {
    await assert.rejects(w.catalogue.importProduct(w.one.id, 'BAD'), /description is missing/)
    await assert.rejects(w.catalogue.importProduct(w.one.id, 'TWIN'), /same name/)
    await assert.rejects(w.catalogue.importProduct(w.one.id, 'A1'), /already imported/)
    await assert.rejects(w.catalogue.importProduct(w.one.id, 'NOPE'), /answered with 404/)
    assert.equal(w.catalogue.list().length, 1)
  })
  await t.test('a second supplier can back up the same product', async () => {
    await w.catalogue.importProduct(w.two.id, 'B1', 1)
    assert.equal(w.catalogue.list().length, 1)
    assert.equal(w.db.all('SELECT * FROM offers').length, 4)
  })
  await t.test('refreshing follows stock and price, and one supplier being down does not stop the other', async () => {
    w.one.state.stock.set('A1-W', 0)
    w.two.state.stock.set('B1-W', 9)
    assert.deepEqual((await w.catalogue.sync()).failed, [])
    assert.deepEqual(w.catalogue.list()[0]!.variants.map((v) => [v.price, v.stock]), [[234_000, 9], [195_000, 5]])
    w.one.state.mood = 'down'
    w.two.state.stock.set('B1-W', 8)
    assert.equal((await w.catalogue.sync()).failed.length, 1)
    assert.equal(w.catalogue.list()[0]!.variants[0]!.stock, 8)
  })
})

test('checkout', async (t) => {
  const w = await world()
  t.after(w.close)
  await w.catalogue.importProduct(w.one.id, 'A1')

  await t.test('the total comes from our prices and nothing is ordered before payment', async () => {
    const res = await w.post('/api/checkout', { ...w.customer, items: [{ variantId: 1, quantity: 2, price: 1 }] })
    assert.equal(res.json().total, 390_000)
    await w.fulfilment.tick()
    assert.equal(w.one.state.orders.size, 0)
  })
  await t.test('bad details, empty carts and missing stock are explained', async () => {
    const say = async (change: object) => (await w.post('/api/checkout', { ...w.customer, items: [{ variantId: 1, quantity: 1 }], ...change })).json().error
    assert.match(await say({ email: 'nope' }), /valid email/)
    assert.match(await say({ items: [] }), /cart is empty/)
    assert.match(await say({ items: [{ variantId: 1, quantity: 6 }] }), /Only 5 of Heated mug, White left/)
    assert.match(await say({ items: [{ variantId: 1, quantity: 3 }, { variantId: 1, quantity: 3 }] }), /Only 5/)
    assert.match(await say({ items: [{ variantId: 99, quantity: 1 }] }), /no longer sold/)
  })
  await t.test('an order is private to whoever has its link', async () => {
    const o = await w.buy([{ variantId: 1, quantity: 1 }])
    assert.equal((await w.app.inject(`/api/orders/${o.number}?token=${o.token}`)).json().status, 'paid')
    assert.equal((await w.app.inject(`/api/orders/${o.number}?token=guess`)).statusCode, 404)
    assert.equal((await w.app.inject(`/api/orders/${o.number}`)).statusCode, 404)
  })
  await t.test('a declined payment cancels the order', async () => {
    const o = await w.buy([{ variantId: 1, quantity: 1 }], 'declined')
    assert.equal(w.orders.status(o.number, o.token).status, 'cancelled')
  })
})

test('payment webhooks', async (t) => {
  const w = await world()
  t.after(w.close)
  await w.catalogue.importProduct(w.one.id, 'A1')
  const o = await w.buy([{ variantId: 1, quantity: 1 }], null)
  const send = (event: object, secret = 'hook') => {
    const body = JSON.stringify(event)
    return w.post('/webhooks/payments', body, { 'x-signature': sign(secret, body) })
  }
  const paid = { id: 'e1', paymentId: o.paymentId, type: 'paid', amount: o.total }

  assert.equal((await send(paid, 'forged')).statusCode, 401)
  await send({ ...paid, id: 'e0', amount: 100 })
  assert.equal(w.orders.status(o.number, o.token).status, 'awaiting payment', 'too little money does not count')
  assert.equal(metrics(w.db, 130).wrongAmounts.length, 1)
  assert.equal((await send(paid)).json().result, 'handled')
  assert.equal((await send(paid)).json().result, 'repeat')
  assert.equal(w.orders.status(o.number, o.token).status, 'paid')
  await send({ ...paid, id: 'e2', type: 'declined' })
  assert.equal(w.orders.status(o.number, o.token).status, 'paid', 'a late decline changes nothing')
  assert.equal(w.orders.status(o.number, o.token).messages.length, 1)
})

test('routing', async (t) => {
  await t.test('an order goes to the cheapest well-rated supplier and is followed to the door', async (t) => {
    const w = await world()
    t.after(w.close)
    await w.catalogue.importProduct(w.one.id, 'A1')
    await w.catalogue.importProduct(w.two.id, 'B1', 1)
    const o = await w.buy([{ variantId: 1, quantity: 2 }, { variantId: 2, quantity: 1 }])
    for (let i = 0; i < 4; i++) await w.fulfilment.tick()
    assert.equal(w.one.state.orders.size, 1, 'both lines went in one supplier order')
    assert.equal(w.two.state.orders.size, 0)
    const seen = w.orders.status(o.number, o.token)
    assert.deepEqual(seen.lines.map((l) => [l.status, l.tracking]), [['delivered', 'TRKS00001KE'], ['delivered', 'TRKS00001KE']])
    assert.deepEqual(seen.messages.map((m) => String(m.subject).replace(o.number, '#')), ['We have your order #', 'Part of # is on its way', 'Part of # has arrived'])
    const m = metrics(w.db, 130)
    assert.deepEqual([m.automated.percent, m.filled.percent], [100, 100])
    assert.deepEqual(m.money, { sales: 585_000, refunds: 0, fees: 16_965, cost: 390_000, profit: 178_035 })
  })
  await t.test('a poorly rated supplier is used only when nobody else has it', async (t) => {
    const w = await world([mug('A1', 500, 5)], [mug('B1', 1200, 1)], [80, 96])
    t.after(w.close)
    await w.catalogue.importProduct(w.one.id, 'A1')
    await w.catalogue.importProduct(w.two.id, 'B1', 1)
    await w.buy([{ variantId: 1, quantity: 1 }])
    await w.buy([{ variantId: 1, quantity: 1 }])
    await w.fulfilment.tick()
    assert.deepEqual([w.two.state.orders.size, w.one.state.orders.size], [1, 1])
  })
  await t.test('when a supplier has run out, the order moves to the next one', async (t) => {
    const w = await world()
    t.after(w.close)
    await w.catalogue.importProduct(w.one.id, 'A1')
    await w.catalogue.importProduct(w.two.id, 'B1', 1)
    const o = await w.buy([{ variantId: 1, quantity: 1 }, { variantId: 2, quantity: 1 }])
    w.one.state.stock.set('A1-W', 0) // sold elsewhere since we last looked
    await w.fulfilment.tick()
    assert.deepEqual(w.orders.status(o.number, o.token).lines.map((l) => l.status), ['ordered', 'ordered'])
    assert.deepEqual([w.one.state.stock.get('A1-B'), w.two.state.stock.get('B1-W')], [4, 4])
  })
  await t.test('when nobody has it, that line is refunded and the rest still ships', async (t) => {
    const w = await world()
    t.after(w.close)
    await w.catalogue.importProduct(w.one.id, 'A1')
    const o = await w.buy([{ variantId: 1, quantity: 1 }, { variantId: 2, quantity: 1 }])
    w.one.state.stock.set('A1-W', 0)
    await w.fulfilment.tick()
    await w.fulfilment.tick()
    assert.deepEqual(w.lines().map((l) => l.status), ['refunded', 'shipped'])
    assert.deepEqual([...w.sandbox!.payments.get(o.paymentId)!.refunds.values()], [195_000], 'paid back once')
    assert.equal(metrics(w.db, 130).filled.percent, 50)
  })
  await t.test('two customers cannot be promised the same last item', async (t) => {
    const w = await world([mug('A1', 1000, 1)])
    t.after(w.close)
    await w.catalogue.importProduct(w.one.id, 'A1')
    await w.buy([{ variantId: 1, quantity: 1 }])
    await w.buy([{ variantId: 1, quantity: 1 }])
    await w.fulfilment.tick()
    assert.deepEqual(w.lines().map((l) => l.status), ['ordered', 'refunded'])
  })
})

test('when a supplier is down', async (t) => {
  const w = await world()
  t.after(w.close)
  await w.catalogue.importProduct(w.one.id, 'A1')
  await w.buy([{ variantId: 1, quantity: 1 }])
  w.one.state.mood = 'down'

  await t.test('it waits longer after each failure, then asks for a person', async () => {
    await w.fulfilment.tick()
    await w.fulfilment.tick()
    assert.equal(w.db.get('SELECT attempts FROM supplier_orders')!.attempts, 1, 'not before the wait is over')
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      w.clock.now += backoff(i)
      await w.fulfilment.tick()
    }
    assert.match(String(metrics(w.db, 130).stuck[0]!.error), /answered with 503/)
  })
  await t.test('a retry works once the supplier is back, and counts as done by hand', async () => {
    w.one.state.mood = 'fine'
    w.fulfilment.retry(1)
    await w.fulfilment.tick()
    assert.deepEqual(w.lines().map((l) => [l.status, l.by_hand]), [['ordered', 1]])
    assert.equal(metrics(w.db, 130).automated.percent, 0)
    assert.throws(() => w.fulfilment.retry(1), /not stuck/)
  })
  await t.test('repeating a request never ships twice', async () => {
    // The supplier took the order but its reply was lost.
    w.db.run("UPDATE supplier_orders SET status = 'placing', ref = NULL")
    await w.fulfilment.tick()
    assert.equal(w.one.state.orders.size, 1)
    assert.equal(w.one.state.stock.get('A1-W'), 4)
  })
  await t.test('or the customer can be refunded', async () => {
    const o = await w.buy([{ variantId: 1, quantity: 1 }])
    w.one.state.mood = 'down'
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      await w.fulfilment.tick()
      w.clock.now += backoff(i)
    }
    w.fulfilment.giveUp(2)
    await w.fulfilment.sendRefunds()
    assert.equal(w.sandbox!.payments.get(o.paymentId)!.refunds.size, 1)
  })
})

test('the back office', async (t) => {
  const w = await world()
  t.after(w.close)
  assert.equal((await w.app.inject('/api/admin/metrics')).statusCode, 401)
  assert.equal((await w.app.inject({ url: '/api/admin/metrics', headers: { cookie: 'session=9999999999999.abc' } })).statusCode, 401)
  const cookie = String((await w.post('/api/admin/login', { password: 'right' })).headers['set-cookie']).split(';')[0]!
  assert.equal((await w.app.inject({ url: '/api/admin/metrics', headers: { cookie } })).statusCode, 200)
  assert.equal((await w.post('/api/admin/import', { supplierId: w.one.id, ref: 'A1' }, { cookie })).statusCode, 201)
  w.clock.now += 13 * 3_600_000
  assert.equal((await w.app.inject({ url: '/api/admin/metrics', headers: { cookie } })).statusCode, 401, 'a session ends')
  for (let i = 0; i < 5; i++) assert.equal((await w.post('/api/admin/login', { password: 'wrong' })).statusCode, 401)
  assert.equal((await w.post('/api/admin/login', { password: 'right' })).statusCode, 429)
})
