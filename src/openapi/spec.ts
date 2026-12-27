export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Delivery Backend API',
    version: '1.0.0',
    description:
      'Production-grade order, async dispatch, high-frequency rider location, realtime SSE/WebSocket tracking, signed payment webhooks, and grounded AI support backend.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'request_id'],
            properties: {
              code: { type: 'string', example: 'INVALID_TRANSITION' },
              message: { type: 'string' },
              details: {},
              request_id: { type: 'string' },
            },
          },
        },
      },
      LatLng: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', example: 12.9716 },
          lng: { type: 'number', example: 77.5946 },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', example: 'ord_0123456789abcdef' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          total: { type: 'number', example: 435 },
          subtotal: { type: 'number', example: 400 },
          delivery_fee: { type: 'number', example: 35 },
          surge_multiplier: { type: 'number', example: 1.0 },
          currency: { type: 'string', example: 'INR' },
          payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'] },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          assigned_rider_id: { type: ['string', 'null'] },
          eta_seconds: { type: ['integer', 'null'] },
          eta_text: { type: ['string', 'null'] },
          is_batched: { type: 'boolean' },
          batch_with_order_id: { type: ['string', 'null'] },
          delay_reason: { type: ['string', 'null'] },
          pickup_location: { $ref: '#/components/schemas/LatLng' },
          dropoff_location: { $ref: '#/components/schemas/LatLng' },
          rider_location: {
            type: ['object', 'null'],
            properties: {
              lat: { type: 'number' },
              lng: { type: 'number' },
              heading: { type: ['number', 'null'] },
              speed_mps: { type: ['number', 'null'] },
              updated_at: { type: 'string' },
            },
          },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['System'],
        summary: 'Health check',
        responses: { '200': { description: 'Healthy' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, rider, or admin',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                  location: { $ref: '#/components/schemas/LatLng' },
                  capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Created with JWT token' } },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Login and receive JWT token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Authenticated' } },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order idempotently',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'Unique client-generated key per order attempt',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items', 'dropoff_location'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer' },
                        unit_price: { type: 'number' },
                      },
                    },
                  },
                  dropoff_location: { $ref: '#/components/schemas/LatLng' },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Order created (or replayed idempotently)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          '409': { description: 'Idempotency-Key conflict with different payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details with live rider location, ETA, and timeline',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Order details',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order state (enqueues async dispatch when READY)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Order status updated' },
          '409': { description: 'Illegal transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Realtime'],
        summary: 'SSE real-time tracking stream (WebSocket also available at /ws/orders/:id/track)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'token', in: 'query', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'text/event-stream emitting snapshot, status, rider_assigned, location, eta, offer, payment' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (every ~5s); riders silent >60s go offline',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  heading: { type: 'number' },
                  speed_mps: { type: 'number' },
                  timestamp: { type: ['number', 'string'] },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location ingested' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders', 'Test Hooks'],
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Active offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['offer_id', 'order_id'],
                        properties: {
                          offer_id: { type: 'string' },
                          order_id: { type: 'string' },
                          expires_at: { type: 'string' },
                          is_batched: { type: 'boolean' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a pending dispatch offer before its 30s TTL expires',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '409': { description: 'Offer expired, already assigned, or rider at capacity' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments', 'Test Hooks'],
        summary: 'Signed payment provider webhook (HMAC-SHA256)',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 't=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Webhook processed (or duplicate acknowledged)' },
          '401': { description: 'Invalid or expired signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'],
        summary: 'Answer order questions strictly from real DB/location tool calls',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Grounded answer with tool_calls trace and delay_reason',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    order_id: { type: 'string' },
                    question: { type: 'string' },
                    answer: { type: 'string' },
                    grounded_status: { type: 'string' },
                    delay_reason: { type: 'string' },
                    delay_summary: { type: 'string' },
                    eta_seconds: { type: ['integer', 'null'] },
                    tool_calls: { type: 'array', items: { type: 'object' } },
                    mode: {
                      type: 'string',
                      enum: ['openai_tools', 'gemini_tools', 'grounded_tools'],
                      description: 'Source used to produce the answer',
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/ops/delays': {
      get: {
        tags: ['Ops'],
        summary: 'Ops delay reason classification report (admin only)',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Delay breakdown' } },
      },
    },
    '/api/ops/surge': {
      get: {
        tags: ['Ops'],
        summary: 'Current surge multiplier for a zone',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'lat', in: 'query', schema: { type: 'number' } },
          { name: 'lng', in: 'query', schema: { type: 'number' } },
        ],
        responses: { '200': { description: 'Surge multiplier info' } },
      },
    },
    '/api/ops/metrics': {
      get: {
        tags: ['Ops'],
        summary: 'Runtime metrics (admin only)',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Metrics snapshot' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Test Hooks'],
        summary: 'Create seeded riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', default: 5 },
                  restaurants: { type: 'integer', default: 1 },
                  customers: { type: 'integer', default: 1 },
                  near: { $ref: '#/components/schemas/LatLng' },
                  rider_capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Created actor IDs and JWT tokens' } },
      },
    },
  },
};
