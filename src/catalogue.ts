import type { Db } from './db.js'
import { Problem } from './problem.js'
import { supplierProduct, type Supplier, type SupplierProduct } from './suppliers.js'

export interface Pricing { usdToKes: number; markupPercent: number }

/** Cost in US cents to a selling price in KES cents: exchange, add the markup, round up to the next 10 shillings. */
export function sellingPrice(cost: number, { usdToKes, markupPercent }: Pricing): number {
  return Math.ceil((cost * usdToKes * (100 + markupPercent)) / 100 / 1000) * 1000
}

export class Catalogue {
  constructor(
    private readonly db: Db,
    private readonly supplierFor: (id: number) => Supplier,
    private readonly pricing: Pricing,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Brings a supplier's product into the shop. Given `into`, it is added as a second source for a product we already
   * sell, matching variants by name, so an order can go to either supplier.
   */
  async importProduct(supplierId: number, ref: string, into?: number): Promise<{ productId: number; variants: number }> {
    if (!this.db.get('SELECT 1 FROM suppliers WHERE id = ?', supplierId)) throw new Problem('There is no such supplier.', 404)
    const p = await this.#fetch(supplierId, ref)
    return this.db.atomic(() => {
      if (this.db.get('SELECT 1 FROM offers WHERE supplier_id = ? AND product_ref = ?', supplierId, ref)) {
        throw new Problem(`${p.title} is already imported from this supplier.`, 409)
      }
      if (into !== undefined && !this.db.get('SELECT 1 FROM products WHERE id = ?', into)) throw new Problem('There is no such product.', 404)
      const productId = into ?? this.db.insert('products', { title: p.title, description: p.description, category: p.category })
      let added = 0
      for (const v of p.variants) {
        let variantId = this.db.get<{ id: number }>('SELECT id FROM variants WHERE product_id = ? AND name = ? COLLATE NOCASE', productId, v.name)?.id
        if (into !== undefined && variantId === undefined) continue
        variantId ??= this.db.insert('variants', { product_id: productId, name: v.name, price: sellingPrice(v.cost, this.pricing) })
        this.db.insert('offers', {
          variant_id: variantId, supplier_id: supplierId, sku: v.sku, product_ref: ref, cost: v.cost, stock: v.stock,
          ship_days: v.shipDays, synced_at: this.now(),
        })
        added++
      }
      if (added === 0) throw new Problem('None of its variants match the ones we sell.')
      return { productId, variants: added }
    })
  }

  /** Refreshes stock and cost from every supplier. One supplier being down does not stop the others. */
  async sync(): Promise<{ checked: number; failed: string[] }> {
    const refs = this.db.all<{ supplier_id: number; product_ref: string }>('SELECT DISTINCT supplier_id, product_ref FROM offers')
    const failed: string[] = []
    await Promise.all(refs.map(async ({ supplier_id, product_ref }) => {
      try {
        const p = await this.#fetch(supplier_id, product_ref)
        this.db.atomic(() => {
          // A variant the supplier no longer lists can't be ordered.
          this.db.run('UPDATE offers SET stock = 0 WHERE supplier_id = ? AND product_ref = ?', supplier_id, product_ref)
          for (const v of p.variants) {
            this.db.run('UPDATE offers SET cost = ?, stock = ?, ship_days = ?, synced_at = ? WHERE supplier_id = ? AND sku = ?',
              v.cost, v.stock, v.shipDays, this.now(), supplier_id, v.sku)
          }
          this.#reprice(supplier_id, product_ref)
        })
      } catch (e) {
        failed.push(`${product_ref}: ${e instanceof Error ? e.message : e}`)
      }
    }))
    return { checked: refs.length, failed }
  }

  /** The price follows the cheapest offer in stock, so a sale never goes below its markup on the best supplier. */
  #reprice(supplierId: number, ref: string) {
    const rows = this.db.all<{ id: number; cost: number | null }>(
      `SELECT v.id, (SELECT MIN(cost) FROM offers o WHERE o.variant_id = v.id AND stock > 0) cost FROM variants v
       WHERE v.id IN (SELECT variant_id FROM offers WHERE supplier_id = ? AND product_ref = ?)`, supplierId, ref)
    for (const r of rows) if (r.cost !== null) this.db.run('UPDATE variants SET price = ? WHERE id = ?', sellingPrice(r.cost, this.pricing), r.id)
  }

  async #fetch(supplierId: number, ref: string): Promise<SupplierProduct> {
    const raw = await this.supplierFor(supplierId).product(ref)
    const parsed = supplierProduct.safeParse(raw)
    if (!parsed.success) throw new Problem(`Not imported: ${parsed.error.issues[0]?.message ?? 'the product is incomplete'}.`)
    const names = parsed.data.variants.map((v) => v.name.toLowerCase())
    if (new Set(names).size !== names.length) throw new Problem('Not imported: two variants have the same name.')
    return parsed.data
  }

  /** What the shop shows. Stock counts only what a single supplier can ship. */
  list() {
    const variants = this.db.all(
      `SELECT v.id, v.product_id, v.name, v.price, COALESCE(MAX(o.stock), 0) stock, MIN(CASE WHEN o.stock > 0 THEN o.ship_days END) shipDays
       FROM variants v LEFT JOIN offers o ON o.variant_id = v.id GROUP BY v.id ORDER BY v.id`)
    return this.db.all('SELECT id, title, description, category FROM products WHERE live = 1 ORDER BY title').map((p) => ({
      ...p, variants: variants.filter((v) => v.product_id === p.id).map(({ product_id, ...v }) => v),
    }))
  }
}
