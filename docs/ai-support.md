# AI order support

`POST /api/support/ask` accepts a customer bearer token and a JSON body:

```json
{
  "orderId": 501,
  "question": "Why is my order late?"
}
```

The response contains a customer-facing `answer`, the authoritative `order`,
`rider` and `timeline` tool results, and an operational `delayClassification`.
The backend tools `getOrderDetails`, `getRiderLocation`, and
`getOrderTimeline` each verify that the authenticated customer owns the order.
The delay category is derived from the recorded payment, order status, rider
assignment, and timeline; `currentStageMinutes` reports elapsed time in the
current recorded status and does not by itself assert an SLA breach.

The structured response has this shape:

```json
{
  "answer": "Your order is currently ready. ...",
  "order": {
    "orderId": 501,
    "status": "READY",
    "createdAt": "2026-12-27T11:00:00.000Z",
    "updatedAt": "2026-12-27T11:30:00.000Z",
    "riderId": 23,
    "paymentStatus": "SUCCEEDED"
  },
  "rider": {
    "riderId": 23,
    "location": {
      "latitude": 19.076,
      "longitude": 72.8777,
      "lastSeenAt": "2026-12-27T11:59:55.000Z"
    },
    "etaMinutes": 2
  },
  "timeline": [],
  "delayClassification": {
    "category": "RIDER_PICKUP",
    "evidence": "The order is READY and rider 23 is assigned; pickup is not recorded.",
    "currentStageMinutes": 5
  }
}
```

The provider is OpenAI-compatible and configurable with
`SUPPORT_LLM_BASE_URL`, `SUPPORT_LLM_MODEL`, and `SUPPORT_LLM_API_KEY`. Defaults
target a local Ollama-compatible endpoint. The model receives only the
non-identifying support intent and may select a constrained response tone; it
does not receive order, customer, payment, rider-location, or ETA data. The
server composes the factual answer from tool results, so the model cannot
invent order status, location, or ETA. Configure and run a compatible model
endpoint for the AI-assisted response tone.
