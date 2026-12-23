import { randomUUID } from 'node:crypto'
import { sign } from './suppliers.js'

export interface PaymentEvent { id: string; paymentId: string; type: 'paid' | 'declined'; amount: number }

export interface PaymentProvider {
  start(order: { number: string; amount: number }): Promise<{ paymentId: string; url: string }>
  /** Safe to repeat with the same key. */
  refund(paymentId: string, amount: number, key: string): Promise<void>
}

/**
 * A stand-in for a real provider such as PayPal or a card processor. It has a pay page and sends signed webhooks the
 * way they do, and moves no money. A real one is added by writing another PaymentProvider.
 */
export class SandboxPayments implements PaymentProvider {
  readonly payments = new Map<string, { number: string; amount: number; state: 'open' | 'paid' | 'declined'; refunds: Map<string, number> }>()

  constructor(private readonly secret: string, private readonly deliver: (body: string, signature: string) => Promise<void>) {}

  async start(order: { number: string; amount: number }) {
    const paymentId = `pay_${randomUUID()}`
    this.payments.set(paymentId, { ...order, state: 'open', refunds: new Map() })
    return { paymentId, url: `/pay.html?id=${paymentId}` }
  }

  async finish(paymentId: string, type: 'paid' | 'declined'): Promise<boolean> {
    const p = this.payments.get(paymentId)
    if (!p || p.state !== 'open') return false
    p.state = type
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, paymentId, type, amount: p.amount } satisfies PaymentEvent)
    await this.deliver(body, sign(this.secret, body))
    return true
  }

  async refund(paymentId: string, amount: number, key: string) {
    this.payments.get(paymentId)?.refunds.set(key, amount)
  }
}
