import { $, api, cart, el, kes, say } from './common.js'

const count = () => { $('cart-link').textContent = `Cart (${Object.values(cart.read()).reduce((a, b) => a + b, 0)})` }

function card(p) {
  const pick = el('select', { ariaLabel: `Choose a ${p.title}` }, ...p.variants.map((v) => el('option', { value: v.id, textContent: v.stock ? v.name : `${v.name}, sold out`, disabled: !v.stock })))
  const price = el('span', { className: 'price' })
  const when = el('span', { className: 'kind' })
  const add = el('button', { textContent: 'Add to cart' })
  const show = () => {
    const v = p.variants.find((x) => x.id === Number(pick.value)) ?? p.variants[0]
    price.textContent = kes(v.price)
    when.textContent = v.stock ? `Arrives in about ${v.shipDays} days` : 'Sold out'
    add.disabled = !v.stock
  }
  pick.addEventListener('change', show)
  add.addEventListener('click', () => {
    cart.set(pick.value, (cart.read()[pick.value] ?? 0) + 1)
    count()
    say(`${p.title} added to your cart.`)
  })
  show()
  return el('article', { className: 'card' }, el('span', { className: 'kind', textContent: p.category }), el('h3', { textContent: p.title }), el('p', { textContent: p.description }), pick, price, when, add)
}

count()
try {
  const products = await api('/api/products')
  $('products').append(...products.map(card))
  if (!products.length) say('There is nothing in the shop yet.')
} catch (e) { say(e.message, true) }
