# Filtmall Shopping · DSH plugin

Shop Filtmall from the DSH right sidebar: describe what you need, compare products, add to cart, check out, and follow orders, delivery and after-sales in the same pane.

## How it works

- Describe a category, budget or use case in the conversation, for example "recommend a moisturizing mask under ¥100". Results land in the sidebar's **Recommendations** view, where you can search, open details, add to cart or buy now.
- The sidebar has four entries: **Home / Cart / Orders / Me**. Product details, checkout, addresses, order details, order service and after-sales are in-pane views; the **Back** control at the top right goes one level up.
- The shop also opens from the **Filtmall shopping** entry on the sidebar's start page, always on Home.

## What you can do

| Task | Where |
| --- | --- |
| Find products, compare prices, read specs | Ask in chat; open a result's details for full specs and same-spec price comparison |
| Add to cart, change quantity, remove | Product card or detail page; adjust directly in the cart |
| Checkout and place an order | Cart → checkout → choose address, review amount, confirm |
| Pay | Open the official mall cashier from checkout or the order detail; the plugin never collects payment |
| Orders and delivery | Orders page: status filters, details and tracking |
| After-sales | Start from an order detail; follow up in After-sales records |
| Contact the seller | Customer-service entries on orders, after-sales or product pages |
| Authorization | Me page: view or revoke shopping and service authorization |

## Pages

- **Home**: summary and shortcuts for cart, seen products, orders, addresses, after-sales and Me.
- **Recommendations / Seen products**: product cards aggregated per conversation, with search, details, add to cart and buy now.
- **Product detail**: image, price, spec switching, parameters, same-spec comparison, quantity, add to cart, buy now.
- **Cart**: selection, quantity, removal, stock hints, subtotal and checkout.
- **Checkout**: address, amount preview, a second confirmation, payment link and payment verification.
- **Orders**: status filters and order detail; actions follow the order status (pay or cancel when unpaid, tracking once shipped, after-sales when completed, service only when cancelled).
- **Addresses**: create, edit, set default, delete; four-level region picker.
- **After-sales**: cross-order list, details, return address and tracking, return shipment.
- **Me**: shopping and service authorization status, revoke and re-authorize.

## Authorization and safety

- Browsing, search and recommendations need no authorization; cart, addresses, orders, checkout and after-sales need one mall authorization.
- Authorization happens in the browser and can be revoked any time from Me. When it is missing, pages only point to Me instead of starting authorization on their own.
- Placing an order, cancelling an order and submitting after-sales all require a second confirmation; payment only opens the official mall cashier.
- No account password is stored; missing fields are never invented, and blocks without data stay hidden.

## Notes

- Prices, stock and promotions follow the live mall page; same-spec comparisons are for reference.
- Customer-service links come from the mall; if one fails to open, re-enter it from the order page.
- After authorization expires or is revoked, pages ask you to re-authorize from Me.
