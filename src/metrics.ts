import type { Db } from './db.js'

const ratio = (part: number, whole: number) => (whole === 0 ? null : Math.round((1000 * part) / whole) / 10)

/** The numbers the shop is judged by. The targets come from its test plan: 80% automated, 95% filled. */
export function metrics(db: Db, usdToKes: number) {
  const one = (sql: string) => Number(Object.values(db.get(sql) ?? {})[0] ?? 0)
  const settled = one("SELECT COUNT(*) FROM order_lines WHERE status <> 'waiting'")
  const byHand = one("SELECT COUNT(*) FROM order_lines WHERE status <> 'waiting' AND by_hand = 1")
  const refunded = one("SELECT COUNT(*) FROM order_lines WHERE status = 'refunded'")
  const sales = one("SELECT SUM(total) FROM orders WHERE status = 'paid'")
  const fees = one("SELECT SUM(fee) FROM orders WHERE status = 'paid'")
  const refunds = one('SELECT SUM(amount) FROM refunds')
  const cost = Math.round(one("SELECT SUM(cost) FROM order_lines WHERE status IN ('ordered','shipped','delivered')") * usdToKes)
  return {
    orders: one("SELECT COUNT(*) FROM orders WHERE status = 'paid'"),
    automated: { percent: ratio(settled - byHand, settled), target: 80 },
    filled: { percent: ratio(settled - refunded, settled), target: 95 },
    money: { sales, refunds, fees, cost, profit: sales - refunds - fees - cost },
    stuck: db.all(
      `SELECT s.id, o.number, p.name supplier, s.error, s.attempts FROM supplier_orders s JOIN orders o ON o.id = s.order_id
       JOIN suppliers p ON p.id = s.supplier_id WHERE s.status = 'stuck' ORDER BY s.id`),
    recent: db.all(
      `SELECT o.number, o.name, o.total, o.status, o.created_at,
         (SELECT GROUP_CONCAT(title || ' × ' || quantity || ' (' || status || ')', '; ') FROM order_lines WHERE order_id = o.id) lines
       FROM orders o ORDER BY o.id DESC LIMIT 20`),
    wrongAmounts: db.all(
      `SELECT o.number, e.amount, o.total FROM payment_events e JOIN orders o ON o.id = e.order_id WHERE e.type = 'paid' AND e.amount <> o.total`),
  }
}
