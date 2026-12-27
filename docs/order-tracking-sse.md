# Order tracking SSE

`GET /api/orders/:id/track` streams tracking events for an order. Send the usual
`Authorization: Bearer <access-token>` header. The owning customer, the order's
restaurant, and admins may connect; other callers receive the standard 404 error.

The response uses `text/event-stream`. Each event has a unique `id`, an `event`
name, and a JSON `data` value:

- `snapshot`: Sent immediately after connecting. Contains `orderId`, current
  `status`, `updatedAt`, and `rider` (`null` if unassigned, otherwise the rider
  ID, the latest fresh location when available, and `etaMinutes`).
- `order.status`: Sent after a committed status change. Data contains `orderId`,
  `status`, and `changedAt`.
- `rider.assigned`: Sent after an offer is accepted. Data contains `orderId`,
  `riderId`, the latest fresh `location` (or `null`), and `etaMinutes` (or
  `null`).
- `rider.location`: Sent when the assigned rider reports a location. Data
  contains `orderId`, `riderId`, `latitude`, `longitude`, `lastSeenAt`,
  `distanceKm`, and recalculated `etaMinutes`.
- A `: keep-alive` comment is sent every 15 seconds.

ETA is an estimate based on straight-line distance and
`ETA_ESTIMATED_SPEED_KMH` (default `25`); it does not account for roads or
traffic.

The server advertises a 3-second reconnect delay. Redis Pub/Sub does not retain
events for replay, so `Last-Event-ID` is not replayed. On every reconnect the
server subscribes again and sends a fresh snapshot, which is authoritative for
the current order state and latest fresh rider location. Clients should replace
their cached state with that snapshot, then apply subsequent events. A client
using the browser's native `EventSource` must use cookie-based authentication;
the current API accepts bearer tokens, so use a fetch-based SSE client that can
set the Authorization header (native `EventSource` needs cookie auth support).
