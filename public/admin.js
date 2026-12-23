import { $, api, el, kes, say } from './common.js'

const tile = (name, value, cls = '') => el('div', {}, el('span', { textContent: name }), el('strong', { textContent: value, className: cls }))
const share = ({ percent, target }) => [percent === null ? 'No orders yet' : `${percent}%`, percent === null ? '' : percent >= target ? 'good' : 'bad']

async function act(work, done) {
  try { await work(); if (done) say(done) } catch (e) { say(e.message, true) }
  await draw()
}

async function draw() {
  let m
  try { m = await api('/api/admin/metrics') } catch (e) {
    $('login').hidden = false
    $('office').hidden = true
    if (e.status !== 401) say(e.message, true)
    return
  }
  $('login').hidden = true
  $('office').hidden = false
  const [auto, autoClass] = share(m.automated)
  const [filled, filledClass] = share(m.filled)
  $('tiles').replaceChildren(
    tile('Paid orders', m.orders), tile(`Handled with no help (target ${m.automated.target}%)`, auto, autoClass), tile(`Items filled (target ${m.filled.target}%)`, filled, filledClass),
    tile('Sales', kes(m.money.sales)), tile('Refunded', kes(m.money.refunds)), tile('Supplier cost and fees', kes(m.money.cost + m.money.fees)), tile('Left over', kes(m.money.profit)))
  $('stuck').replaceChildren(...(m.stuck.length ? m.stuck.map((s) => {
    const retry = el('button', { textContent: 'Try again' })
    const refund = el('button', { textContent: 'Refund the customer', className: 'quiet' })
    retry.addEventListener('click', () => act(() => api(`/api/admin/stuck/${s.id}/retry`, {}), 'Trying again.'))
    refund.addEventListener('click', () => act(() => api(`/api/admin/stuck/${s.id}/refund`, {}), 'Refunded.'))
    return el('p', {}, el('strong', { textContent: `${s.number}, ${s.supplier}` }), ` ${s.error} ${s.attempts} tries. Before a refund, check with the supplier that they did not take it. `, retry, ' ', refund)
  }) : [el('p', { textContent: 'Nothing. Every order is moving by itself.' })]))
  $('recent').replaceChildren(...m.recent.map((o) => el('tr', {}, el('td', { textContent: o.number }), el('td', { textContent: o.name }), el('td', { textContent: o.lines }), el('td', { className: 'num', textContent: kes(o.total) }), el('td', { textContent: o.status }))))
}

async function lists() {
  if ($('office').hidden) return
  const suppliers = await api('/api/admin/suppliers')
  $('import').supplierId.replaceChildren(...suppliers.map((s) => el('option', { value: s.id, textContent: `${s.name} (${s.rating}%)` })))
  const products = await api('/api/products')
  $('import').into.replaceChildren($('import').into.options[0], ...products.map((p) => el('option', { value: p.id, textContent: p.title })))
}

$('login').addEventListener('submit', async (e) => {
  e.preventDefault()
  say('')
  await act(() => api('/api/admin/login', { password: e.target.password.value }))
  e.target.reset()
  await lists()
})
$('import').addEventListener('submit', async (e) => {
  e.preventDefault()
  const f = e.target
  await act(() => api('/api/admin/import', { supplierId: Number(f.supplierId.value), ref: f.ref.value, ...(f.into.value ? { into: Number(f.into.value) } : {}) }), 'Imported.')
  await lists()
})
$('sync').addEventListener('click', () => act(async () => {
  const { checked, failed } = await api('/api/admin/sync', {})
  if (failed.length) throw new Error(`${failed.length} of ${checked} products could not be refreshed. ${failed.join(' ')}`)
}, 'Stock and prices are up to date.'))

await draw()
await lists()
setInterval(() => { if (!$('office').hidden) draw() }, 5000)
