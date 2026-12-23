# dropship-hub

A dropshipping shop that runs itself. Products are imported from suppliers, each paid order is sent to the best supplier that has the goods, and the customer hears when it ships or gets their money back when nobody can fill it. TypeScript on Node.js with SQLite, and plain HTML pages for the shop and the back office.

It started as a project proposal, requirements and design for a dropshipping store on Shopify at KCA University. This version replaces Shopify and its apps with a backend of its own. The shop, suppliers and products in the demo are made up, and its payments are a sandbox: no money moves.

## Try it

You need Node.js 22.13 or later.

```bash
npm install
npm run demo
```

Open http://localhost:3000 and buy something. Two pretend suppliers run beside the shop behind their own HTTP APIs, so the order really is routed, placed, shipped and delivered, in about fifteen seconds. The back office is at http://localhost:3000/admin.html, password `demo-password`.

## What happens to an order

```text
cart ──> checkout ──> payment page ──signed webhook──> paid
                                                        │
      ┌──────────────── pick a supplier for each item <─┘
      │                         ^
      v                         │ out of stock: try the next one
 place the order ───────────────┤
      │                         └─ nobody has it: refund that item
      v
   ordered ──> shipped ──> delivered      (the customer is told at each step)
```

- **Picking a supplier:** suppliers rated 95% or better come first, then the cheapest, then the fastest. A weaker supplier is used only when nobody better has the item. One order can be split between suppliers.
- **When a supplier is down:** the order is tried again after 1, 2, 4 and 8 minutes. After five failures it is listed in the back office for a person to retry or refund.
- **Imports:** a product with a missing price, description or variant is refused, and the reason is shown. The same product can be imported from a second supplier as a backup. Stock and prices are refreshed every 15 minutes.
- **Numbers to watch:** the share of items handled with no help (target 80%) and the share filled (target 95%), next to sales, fees, supplier cost and what is left.

## Things that go wrong, and what stops them

| Risk | What the code does |
| --- | --- |
| A supplier's reply is lost and the order is sent again | Every supplier order has a key that stays the same on a retry, so it can't ship twice |
| A payment webhook is forged, repeated or for too little | Its HMAC signature is checked, each event counts once, and the amount must equal the total |
| The browser sends its own price | Prices only ever come from the catalogue |
| Two people buy the last one | Stock is held when an order is routed, in the same transaction |
| The server stops halfway | Every step reads its work from the database and saves the result, so it carries on after a restart |
| A supplier puts HTML in a product name | Pages only ever insert text, under a strict content security policy |

## Running it for real

```bash
npm run build
ADMIN_PASSWORD=... SESSION_SECRET=... WEBHOOK_SECRET=... npm start
```

`USD_TO_KES` and `MARKUP_PERCENT` set the prices. Two things have to be added first: a real payment provider (write another `PaymentProvider` in [src/payments.ts](src/payments.ts)) and something that sends the rows in the `messages` table as email. A supplier needs an API like the one in [src/demo-supplier.ts](src/demo-supplier.ts), or its own class with the same three methods.

## Tests

```bash
npm test        # the rules, against pretend suppliers over real HTTP
npm run e2e     # buying and importing in Chrome
```
