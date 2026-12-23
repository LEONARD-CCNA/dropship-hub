import { $, api, cart, el, kes, say } from './common.js'

const products = await api('/api/products').catch((e) => { say(e.message, true); return [] })
const variants = new Map(products.flatMap((p) => p.variants.map((v) => [String(v.id), { ...v, title: `${p.title}, ${v.name}` }])))

function draw() {
  const items = Object.entries(cart.read()).filter(([id]) => variants.has(id))
  $('empty').hidden = items.length > 0
  $('full').hidden = items.length === 0
  $('items').replaceChildren(...items.map(([id, quantity]) => {
    const v = variants.get(id)
    const input = el('input', { type: 'number', min: 1, max: 20, value: quantity, ariaLabel: `Quantity of ${v.title}` })
    input.addEventListener('change', () => { cart.set(id, Number(input.value)); draw() })
    const remove = el('button', { textContent: 'Remove', className: 'quiet', ariaLabel: `Remove ${v.title}` })
    remove.addEventListener('click', () => { cart.set(id, 0); draw() })
    return el('tr', {}, el('td', { textContent: v.title }), el('td', {}, input), el('td', { className: 'num', textContent: kes(v.price * quantity) }), el('td', {}, remove))
  }))
  $('total').textContent = kes(items.reduce((sum, [id, q]) => sum + variants.get(id).price * q, 0))
}

$('checkout').addEventListener('submit', async (e) => {
  e.preventDefault()
  const button = e.target.querySelector('button')
  button.disabled = true
  try {
    const items = Object.entries(cart.read()).filter(([id]) => variants.has(id)).map(([id, quantity]) => ({ variantId: Number(id), quantity }))
    const order = await api('/api/checkout', { ...Object.fromEntries(new FormData(e.target)), items })
    sessionStorage.setItem('order', `/order.html?number=${order.number}&token=${order.token}`)
    cart.clear()
    location.href = order.payUrl
  } catch (err) {
    say(err.message, true)
    button.disabled = false
  }
})
draw()
