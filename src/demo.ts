import type { Db } from './db.js'
import type { SupplierProduct } from './suppliers.js'

const item = (ref: string, title: string, category: string, description: string, variants: [name: string, cost: number, stock: number, days: number][]): SupplierProduct => ({
  ref, title, category, description,
  variants: variants.map(([name, cost, stock, shipDays]) => ({ sku: `${ref}-${name.toUpperCase().replace(/\W+/g, '')}`, name, cost, stock, shipDays })),
})

/** Two made-up suppliers. Some items are sold by both, so an order has somewhere else to go. */
export const LAKESIDE = [
  item('L-EAR1', 'Wireless earbuds', 'Audio', 'In-ear buds with a charging case and touch controls. About six hours on a charge.', [['Black', 890, 40, 9], ['White', 890, 3, 9]]),
  item('L-CHG1', '20W USB-C charger', 'Power', 'A small wall charger with a UK plug, for phones and tablets.', [['Single port', 420, 120, 8], ['Two ports', 610, 60, 8]]),
  item('L-PWR1', 'Power bank 10,000 mAh', 'Power', 'Slim power bank with USB-C in and out and a battery display.', [['Black', 1150, 25, 10], ['Blue', 1150, 0, 10]]),
  item('L-LMP1', 'Clip-on reading lamp', 'Home', 'A bendy LED lamp with three brightness levels, charged by USB-C.', [['White', 520, 35, 9]]),
  item('L-MSE1', 'Quiet wireless mouse', 'Computing', 'A silent-click mouse with a USB receiver and one AA battery.', [['Grey', 480, 80, 9], ['Pink', 480, 22, 9]]),
]
export const HARBOUR = [
  item('H-778', 'Wireless earbuds with case', 'Audio', 'Touch control earbuds with a charging case, sold in two colours.', [['Black', 940, 200, 6], ['White', 940, 150, 6]]),
  item('H-102', 'Power bank 10,000 mAh', 'Power', 'Ten thousand mAh power bank with a small screen and USB-C.', [['Black', 1090, 60, 12], ['Blue', 1210, 45, 12]]),
  item('H-311', 'Phone stand', 'Desk', 'A folding aluminium stand for phones and small tablets.', [['Silver', 310, 90, 7], ['Black', 310, 64, 7]]),
  item('H-415', 'USB-C hub, 6 in 1', 'Computing', 'HDMI, card reader, two USB-A ports, USB-C data and pass-through charging.', [['Grey', 1680, 18, 7]]),
]

export function addDemoSuppliers(db: Db, lakeside: { url: string; secret: string }, harbour: { url: string; secret: string }) {
  return {
    lakeside: db.insert('suppliers', { name: 'Lakeside Gadgets', ...lakeside, rating: 97 }),
    harbour: db.insert('suppliers', { name: 'Harbour Direct', ...harbour, rating: 96 }),
  }
}
