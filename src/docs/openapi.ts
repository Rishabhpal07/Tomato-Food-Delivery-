const bearerAuth = [{ bearerAuth: [] }]
const jsonBody = (schema: Record<string, unknown>) => ({
  required: true,
  content: { 'application/json': { schema } },
})
const jsonResponse = (schema: Record<string, unknown>) => ({
  description: 'Successful response',
  content: { 'application/json': { schema } },
})

const idParameter = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'integer', minimum: 1 },
}

export const openApiDocument = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Food Delivery API',
    version: '1.0.0',
    description: 'Authentication, orders, payments, rider dispatch, tracking, and support.',
  },
  servers: [{ url: '/' }],
  tags: [
    { name: 'Authentication' },
    { name: 'Orders' },
    { name: 'Riders' },
    { name: 'Payments' },
    { name: 'Support' },
    { name: 'Evaluation' },
    { name: 'System' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: {},
            },
          },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'integer' },
          status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          total: { type: 'string', example: '100.00' },
        },
      },
      EvalActorsResponse: {
        type: 'object',
        required: ['riders', 'restaurants', 'customers'],
        properties: {
          riders: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token', 'capacity'],
              properties: {
                id: { type: 'integer' },
                token: { type: 'string' },
                capacity: { type: 'integer' },
              },
            },
          },
          restaurants: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token'],
              properties: { id: { type: 'integer' }, token: { type: 'string' } },
            },
          },
          customers: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'token'],
              properties: { id: { type: 'integer' }, token: { type: 'string' } },
            },
          },
        },
      },
    },
  },
  paths: {
    '/healthz': {
      get: { tags: ['System'], summary: 'Liveness check', responses: { 200: jsonResponse({ type: 'object' }) } },
    },
    '/readyz': {
      get: { tags: ['System'], summary: 'Database and Redis readiness check', responses: { 200: jsonResponse({ type: 'object' }), 503: { description: 'Dependency unavailable' } } },
    },
    '/api/auth/register': {
      post: {
        tags: ['Authentication'],
        summary: 'Register a customer',
        requestBody: jsonBody({
          type: 'object',
          required: ['email', 'password'],
          properties: { name: { type: 'string' }, email: { type: 'string', format: 'email' }, password: { type: 'string', minLength: 7 } },
        }),
        responses: { 201: jsonResponse({ type: 'object' }), 400: { description: 'Invalid body' } },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Authentication'],
        summary: 'Log in',
        requestBody: jsonBody({
          type: 'object',
          required: ['email', 'password'],
          properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } },
        }),
        responses: { 200: jsonResponse({ type: 'object' }), 401: { description: 'Invalid credentials' } },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order',
        security: bearerAuth,
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: jsonBody({
          type: 'object',
          required: ['restaurantId', 'items', 'deliveryAddress', 'deliveryLatitude', 'deliveryLongitude'],
          properties: {
            restaurantId: { type: 'integer' },
            items: { type: 'array', items: { type: 'object', required: ['menuItemId', 'quantity'], properties: { menuItemId: { type: 'integer' }, quantity: { type: 'integer' } } } },
            deliveryAddress: { type: 'string' },
            deliveryLatitude: { type: 'number' },
            deliveryLongitude: { type: 'number' },
          },
        }),
        responses: { 201: jsonResponse({ $ref: '#/components/schemas/Order' }), 400: { description: 'Invalid order' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get an order',
        security: bearerAuth,
        parameters: [idParameter],
        responses: { 200: jsonResponse({ $ref: '#/components/schemas/Order' }), 404: { description: 'Order not found' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status',
        security: bearerAuth,
        parameters: [idParameter],
        requestBody: jsonBody({ type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }, cancellationReason: { type: 'string' } } }),
        responses: { 200: jsonResponse({ $ref: '#/components/schemas/Order' }), 409: { description: 'Illegal state transition' } },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Orders'],
        summary: 'Stream order status, rider assignment, and location events',
        description: 'SSE events are documented in docs/order-tracking-sse.md. Reconnects receive a current snapshot; Last-Event-ID replay is not supported.',
        security: bearerAuth,
        parameters: [idParameter, { name: 'Last-Event-ID', in: 'header', schema: { type: 'string' } }],
        responses: { 200: { description: 'Server-Sent Events', content: { 'text/event-stream': { schema: { type: 'string' } } } }, 404: { description: 'Order not found' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Update rider location',
        security: bearerAuth,
        parameters: [idParameter],
        requestBody: jsonBody({ type: 'object', required: ['latitude', 'longitude', 'timestamp'], properties: { latitude: { type: 'number', minimum: -90, maximum: 90 }, longitude: { type: 'number', minimum: -180, maximum: 180 }, timestamp: { type: 'string', format: 'date-time' } } }),
        responses: { 200: jsonResponse({ type: 'object' }), 403: { description: 'Forbidden' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List live rider offers',
        security: bearerAuth,
        parameters: [idParameter],
        responses: {
          200: jsonResponse({
            type: 'object',
            required: ['offers'],
            properties: {
              offers: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['offer_id', 'order_id'],
                  properties: {
                    offer_id: { type: 'integer' },
                    order_id: { type: 'integer' },
                  },
                },
              },
            },
          }),
          403: { description: 'Forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Accept a dispatch offer',
        security: bearerAuth,
        parameters: [idParameter, { name: 'offerId', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
        responses: { 200: jsonResponse({ type: 'object' }), 409: { description: 'Offer expired or unavailable' } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        summary: 'Reject a dispatch offer',
        security: bearerAuth,
        parameters: [idParameter, { name: 'offerId', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
        responses: { 200: jsonResponse({ type: 'object' }), 409: { description: 'Offer expired or unavailable' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Receive a signed mock payment webhook',
        parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string', example: 't=1730000000,v1=hex-hmac' } }],
        requestBody: jsonBody({
          type: 'object',
          required: ['id', 'type', 'data'],
          properties: {
            id: { type: 'string' },
            type: { type: 'string', enum: ['payment.succeeded'] },
            data: {
              type: 'object',
              required: ['order_id', 'amount'],
              properties: {
                order_id: { type: 'string', pattern: '^[1-9][0-9]*$' },
                amount: { type: 'number', exclusiveMinimum: 0 },
              },
            },
          },
        }),
        responses: {
          200: jsonResponse({ type: 'object' }),
          401: { description: 'Invalid signature or stale timestamp' },
          409: { description: 'Replayed event or amount mismatch' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Ask about an order or delivery delay',
        security: bearerAuth,
        requestBody: jsonBody({ type: 'object', required: ['orderId', 'question'], properties: { orderId: { type: 'integer' }, question: { type: 'string', maxLength: 1000 } } }),
        responses: { 200: jsonResponse({ type: 'object', description: 'Database-grounded support answer; deterministic fallback is used if the optional LLM is unavailable.' }), 404: { description: 'Order not found' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create evaluation actors (enabled only by ENABLE_EVAL_ENDPOINT=true)',
        requestBody: jsonBody({
          type: 'object',
          required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'],
          properties: {
            riders: { type: 'integer', minimum: 0, maximum: 500 },
            restaurants: { type: 'integer', minimum: 0, maximum: 500 },
            customers: { type: 'integer', minimum: 0, maximum: 500 },
            near: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } } },
            rider_capacity: { type: 'integer', minimum: 1 },
          },
        }),
        responses: { 201: jsonResponse({ $ref: '#/components/schemas/EvalActorsResponse' }), 404: { description: 'Endpoint disabled' } },
      },
    },
  },
} as const
