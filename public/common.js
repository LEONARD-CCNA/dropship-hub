export const $ = (id) => document.getElementById(id)
export const kes = (cents) => `KES ${(cents / 100).toLocaleString('en-KE')}`

/** Builds an element. Text is always set as text, so nothing from a supplier or customer can become markup. */
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}

export async function api(path, data) {
  const res = await fetch(path, data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(body.error ?? 'Something went wrong. Please try again.'), { status: res.status })
  return body
}

export function say(text, bad = false) {
  $('message').textContent = text
  $('message').classList.toggle('error', bad)
}

export const cart = {
  read: () => { try { return JSON.parse(localStorage.getItem('cart')) ?? {} } catch { return {} } },
  set(id, quantity) {
    const items = cart.read()
    if (quantity > 0) items[id] = Math.min(quantity, 20)
    else delete items[id]
    localStorage.setItem('cart', JSON.stringify(items))
  },
  clear: () => localStorage.removeItem('cart'),
}
