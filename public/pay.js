import { $, api, kes, say } from './common.js'

const id = new URLSearchParams(location.search).get('id') ?? ''
const url = `/sandbox/payments/${encodeURIComponent(id)}`
try {
  const p = await api(url)
  $('number').textContent = p.number
  $('amount').textContent = kes(p.amount)
  if (p.state !== 'open') throw new Error('This payment is already finished.')
} catch (e) {
  say(e.message, true)
  $('buttons').hidden = true
}
for (const result of ['paid', 'declined']) {
  $(result).addEventListener('click', async () => {
    $('paid').disabled = $('declined').disabled = true
    try {
      await api(url, { result })
      location.href = sessionStorage.getItem('order') ?? '/'
    } catch (e) { say(e.message, true) }
  })
}
