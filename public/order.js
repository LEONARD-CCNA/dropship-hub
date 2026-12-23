import { $, api, el, kes, say } from './common.js'

const q = new URLSearchParams(location.search)
const number = q.get('number') ?? ''
$('number').textContent = number

async function draw() {
  try {
    const o = await api(`/api/orders/${encodeURIComponent(number)}?token=${encodeURIComponent(q.get('token') ?? '')}`)
    say({ paid: 'Paid. This page updates by itself.', cancelled: 'The payment did not go through, so nothing was ordered.', 'awaiting payment': 'We are waiting for your payment.' }[o.status], o.status === 'cancelled')
    $('lines').replaceChildren(...o.lines.map((l) => el('tr', {}, el('td', { textContent: l.title }), el('td', { className: 'num', textContent: l.quantity }), el('td', { className: 'num', textContent: kes(l.price * l.quantity) }), el('td', {}, el('span', { className: `tag ${l.status}`, textContent: l.status })), el('td', { textContent: l.tracking ?? '' }))))
    $('messages').replaceChildren(...o.messages.map((m) => el('p', {}, el('strong', { textContent: m.subject }), el('br'), m.body)))
    if (o.lines.some((l) => !['delivered', 'refunded'].includes(l.status)) && o.status !== 'cancelled') setTimeout(draw, 3000)
  } catch (e) { say(e.message, true) }
}
draw()
