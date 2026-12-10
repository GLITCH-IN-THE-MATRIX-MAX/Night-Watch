import type { INestApplication } from '@nestjs/common';
import {
  DocumentBuilder,
  SwaggerModule,
  type ApiBodyOptions,
  type ApiResponseOptions,
  type ReferenceObject,
  type SchemaObject,
} from '@nestjs/swagger';

import { STATUS_FOR_CODE } from './domain/errors.js';
import {
  DECISIONS,
  EVENT_TYPES,
  FRAUD_REASONS,
  REASON_ACCOUNT_FROZEN,
  REASON_HOLD_CAPACITY_EXCEEDED,
  REASON_INSUFFICIENT_FUNDS,
} from './domain/models.js';
import { TYPE_SCHEMA, type FieldSpec } from './validation/schema.js';

const ref = (name: string): ReferenceObject => ({
  $ref: '#/components/schemas/' + name,
});

function objectSchema(
  properties: Record<string, SchemaObject | ReferenceObject>,
  required = Object.keys(properties),
): SchemaObject {
  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
  };
}

const text: SchemaObject = { type: 'string' };
const integer: SchemaObject = { type: 'integer' };
const boolean: SchemaObject = { type: 'boolean' };
const dhakaTimestamp: SchemaObject = {
  type: 'string',
  format: 'date-time',
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\+06:00$',
  description: 'Dhaka time with whole seconds and the +06:00 offset.',
  example: '2026-12-10T22:30:00+06:00',
};

/** Reuse the request validator's field types, enum values and required-key rules. */
function fieldsSchema(fields: readonly FieldSpec[]): SchemaObject {
  return objectSchema(
    Object.fromEntries(fields.map((field) => [field.name, fieldSchema(field)])),
    fields.filter((field) => !field.optionalKey).map((field) => field.name),
  );
}

function fieldSchema(field: FieldSpec): SchemaObject | ReferenceObject {
  switch (field.kind) {
    case 'str':
      return field.nullable ? { ...text, nullable: true } : text;
    case 'int':
      return field.minimum === undefined
        ? integer
        : { ...integer, minimum: field.minimum };
    case 'bool':
      return boolean;
    case 'enum':
      return { ...text, enum: [...(field.enum ?? [])] };
    case 'ts':
      return dhakaTimestamp;
    case 'date':
      return {
        ...text,
        format: 'date',
        ...(field.nullable ? { nullable: true } : {}),
      };
    case 'object':
      return fieldsSchema(field.children ?? []);
    case 'array':
      return { type: 'array', items: fieldsSchema(field.children ?? []) };
    case 'ruleset':
      return ref('Ruleset');
  }
}

const decision: SchemaObject = { ...text, enum: [...DECISIONS] };
const fraudReason: SchemaObject = { ...text, enum: [...FRAUD_REASONS] };
const ruleset = objectSchema({
  version: text,
  default: objectSchema({ decision, reason: fraudReason }),
  rules: {
    type: 'array',
    items: objectSchema({
      id: text,
      priority: integer,
      enabled: boolean,
      text: { ...text, description: 'The rule in spoken English.' },
    }),
  },
});

const eventSchemas = Object.fromEntries(
  EVENT_TYPES.map((type) => {
    const fields = fieldsSchema(TYPE_SCHEMA[type]);
    return [
      type,
      objectSchema(
        {
          session_id: { ...text, description: 'Identifies an isolated night.' },
          seq: { ...integer, minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
          type: { ...text, enum: [type] },
          ts: dhakaTimestamp,
          received_at: dhakaTimestamp,
          ...fields.properties,
        },
        [
          'session_id',
          'seq',
          'type',
          'ts',
          'received_at',
          ...(fields.required ?? []),
        ],
      ),
    ];
  }),
);

const ack = objectSchema({
  decision: { ...text, enum: ['ACK'] },
  reason_codes: {
    type: 'array',
    items: { ...text, enum: ['NONE'] },
    minItems: 1,
    maxItems: 1,
  },
  matched_rules: { type: 'array', items: text, maxItems: 0 },
  actions: { type: 'array', items: ref('FreezeAction'), maxItems: 0 },
});
const freezeAction = objectSchema({
  type: { ...text, enum: ['FREEZE'] },
  account_id: text,
});
const moneyDecision = objectSchema(
  {
    decision,
    reason_codes: {
      type: 'array',
      items: {
        ...text,
        enum: [
          ...FRAUD_REASONS,
          REASON_ACCOUNT_FROZEN,
          REASON_INSUFFICIENT_FUNDS,
          REASON_HOLD_CAPACITY_EXCEEDED,
        ],
      },
    },
    matched_rules: { type: 'array', items: text },
    actions: { type: 'array', items: ref('FreezeAction'), maxItems: 1 },
    balance_after: {
      ...integer,
      description: 'Available account balance in whole Taka.',
    },
    facts: {
      type: 'object',
      additionalProperties: true,
      description: 'Rule facts computed for events that reach rule evaluation.',
    },
    explanation: text,
  },
  [
    'decision',
    'reason_codes',
    'matched_rules',
    'actions',
    'balance_after',
    'explanation',
  ],
);

const demoSessionId = 'swagger-demo';
const demoTime = '2026-12-10T22:30:00+06:00';
const demoEnvelope = (seq: number, ts: string) => ({
  session_id: demoSessionId,
  seq,
  ts,
  received_at: ts,
});

export const decideRequest: ApiBodyOptions = {
  required: true,
  schema: {
    oneOf: EVENT_TYPES.map(ref),
    discriminator: { propertyName: 'type' },
  },
  examples: {
    sessionStart: {
      summary: '1. Start a demo session',
      value: {
        ...demoEnvelope(1, demoTime),
        type: 'SESSION_START',
        config: {
          night_start: demoTime,
          night_end: '2026-12-11T04:00:00+06:00',
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 1500,
          accounts: [
            { account_id: 'A-DEMO', customer_id: 'C-DEMO', balance: 10000 },
          ],
          rules: {
            version: 'demo',
            default: { decision: 'APPROVE', reason: 'NONE' },
            rules: [],
          },
        },
      },
    },
    transfer: {
      summary: '2. Submit a transfer',
      value: {
        ...demoEnvelope(2, '2026-12-10T22:30:01+06:00'),
        type: 'TRANSFER',
        customer: {
          id: 'C-DEMO',
          segment: 'SALARIED',
          age_band: '26-35',
          account_age_days: 365,
          last_active_days: 0,
          avg_monthly_out: 5000,
          home_geo: 'Dhaka',
        },
        account_id: 'A-DEMO',
        amount: 1500,
        rail: 'NPSB',
        device_id: 'D-DEMO',
        geo: 'Dhaka',
        counterparty: {
          account_id: 'X-DEMO',
          bank: 'Demo Bank',
          name: 'Demo Payee',
          first_seen: null,
        },
      },
    },
    sessionEnd: {
      summary: '3. End the session',
      value: {
        ...demoEnvelope(3, '2026-12-10T22:30:02+06:00'),
        type: 'SESSION_END',
      },
    },
  },
};

export const decideReply: ApiResponseOptions = {
  status: 200,
  description: 'Acknowledgement or money decision.',
  content: {
    'application/json': {
      schema: { oneOf: [ref('Acknowledgement'), ref('MoneyDecision')] },
      examples: {
        ack: {
          summary: 'Acknowledged event',
          value: {
            decision: 'ACK',
            reason_codes: ['NONE'],
            matched_rules: [],
            actions: [],
          },
        },
        approved: {
          summary: 'Approved transfer',
          value: {
            decision: 'APPROVE',
            reason_codes: ['NONE'],
            matched_rules: [],
            actions: [],
            balance_after: 8500,
            facts: {},
            explanation: 'APPROVE by default.',
          },
        },
      },
    },
  },
};

export function decideError(
  status: number,
  description: string,
): ApiResponseOptions {
  const codes =
    status === 500
      ? ['INTERNAL']
      : Object.entries(STATUS_FOR_CODE)
          .filter(([, codeStatus]) => codeStatus === status)
          .map(([code]) => code);
  return {
    status,
    description,
    schema: objectSchema({ error: { ...text, enum: codes } }),
  };
}

export function setupSwagger(app: INestApplication): void {
  const config = new DocumentBuilder()
    .setTitle('Night Watch API')
    .setDescription(
      'Submit banking events and inspect the decisions returned by the Night Watch fraud rule engine.',
    )
    .setVersion('1.0')
    .setOpenAPIVersion('3.0.3')
    .build();

  SwaggerModule.setup(
    'docs',
    app,
    () => {
      const document = SwaggerModule.createDocument(app, config);
      document.components = {
        ...document.components,
        schemas: {
          ...document.components?.schemas,
          ...eventSchemas,
          Ruleset: ruleset,
          Acknowledgement: ack,
          FreezeAction: freezeAction,
          MoneyDecision: moneyDecision,
        },
      };
      return document;
    },
    {
      customSiteTitle: 'Night Watch API',
      jsonDocumentUrl: '/docs/openapi.json',
      raw: ['json'],
      swaggerOptions: { displayRequestDuration: true, validatorUrl: null },
    },
  );
}
