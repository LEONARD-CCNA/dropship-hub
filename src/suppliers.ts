import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

/** What a supplier has to tell us about a product before we will sell it. */
export const supplierProduct = z.object({
  ref: z.string().min(1),
  title: z.string().trim().min(3, 'the title is missing'),
  description: z.string().trim().min(10, 'the description is missing or too short'),
  category: z.string().trim().min(1, 'the category is missing'),
  variants: z.array(z.object({
    sku: z.string().min(1, 'a variant has no SKU'),
    name: z.string().trim().min(1, 'a variant has no name'),
    cost: z.number('a price is missing').int().positive('a price is missing'), // US cents, shipping included
    stock: z.number().int().nonnegative(),
    shipDays: z.number().int().positive(),
  })).min(1, 'it has no variants'),
})
export type SupplierProduct = z.infer<typeof supplierProduct>

export interface PlaceOrder {
  key: string
  lines: { sku: string; quantity: number }[]
  shipTo: { name: string; phone: string; address: string }
}
export type PlaceResult = { ok: true; ref: string } | { ok: false; outOfStock: string[] }
export interface Tracking { status: 'ordered' | 'shipped' | 'delivered'; tracking: string | null }

export interface Supplier {
  product(ref: string): Promise<unknown>
  /** Safe to repeat with the same key: a supplier never ships one key twice. */
  place(order: PlaceOrder): Promise<PlaceResult>
  track(ref: string): Promise<Tracking>
}

export class SupplierDown extends Error {}

export const sign = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('hex')
export const signatureMatches = (secret: string, body: string, signature: string) => {
  const good = Buffer.from(sign(secret, body))
  const given = Buffer.from(signature)
  return good.length === given.length && timingSafeEqual(good, given)
}

const placeReply = z.union([
  z.object({ ref: z.string().min(1) }),
  z.object({ outOfStock: z.array(z.string()).min(1) }),
])
const trackReply = z.object({ status: z.enum(['ordered', 'shipped', 'delivered']), tracking: z.string().nullable() })

/** Talks to a supplier's JSON API. Each request is signed with the secret we share with that supplier. */
export class HttpSupplier implements Supplier {
  constructor(private readonly url: string, private readonly secret: string, private readonly timeout = 5000) {}

  async product(ref: string) {
    return (await this.#call('GET', `/products/${encodeURIComponent(ref)}`)).body
  }

  async place(order: PlaceOrder): Promise<PlaceResult> {
    const { body } = await this.#call('POST', '/orders', order)
    const reply = this.#read(placeReply, body)
    return 'ref' in reply ? { ok: true, ref: reply.ref } : { ok: false, outOfStock: reply.outOfStock }
  }

  async track(ref: string): Promise<Tracking> {
    return this.#read(trackReply, (await this.#call('GET', `/orders/${encodeURIComponent(ref)}`)).body)
  }

  #read<T>(shape: z.ZodType<T>, body: unknown): T {
    const parsed = shape.safeParse(body)
    if (!parsed.success) throw new SupplierDown('The supplier sent a reply we do not understand.')
    return parsed.data
  }

  async #call(method: string, path: string, data?: unknown): Promise<{ status: number; body: unknown }> {
    const text = data === undefined ? '' : JSON.stringify(data)
    let res: Response
    try {
      res = await fetch(this.url + path, {
        method,
        headers: { 'content-type': 'application/json', 'x-signature': sign(this.secret, method + path + text) },
        ...(data === undefined ? {} : { body: text }),
        signal: AbortSignal.timeout(this.timeout),
        redirect: 'error',
      })
      // 409 is a proper answer: the supplier has run out.
      if (!res.ok && res.status !== 409) throw new SupplierDown(`The supplier answered with ${res.status}.`)
      return { status: res.status, body: await res.json() }
    } catch (e) {
      if (e instanceof SupplierDown) throw e
      throw new SupplierDown(e instanceof Error && e.name === 'TimeoutError' ? 'The supplier took too long to answer.' : 'The supplier could not be reached.')
    }
  }
}
