import {
  WORKFLOW_ACTION_CATALOG,
  WORKFLOW_CONNECTOR_CATALOG,
  WORKFLOW_SCHEMA_V1,
  validateWorkflowDefinition,
} from './index';

const role = { kind: 'role', role_key: 'admin' };

/** Minimal valid flow whose start stage a role fills (system starts allowed). */
const flow = (extra: Record<string, unknown> = {}, startExtra: Record<string, unknown> = {}): any => ({
  schema: WORKFLOW_SCHEMA_V1,
  key: 'renovacion',
  name: 'Renovación',
  fields: [
    { key: 'nombre', type: 'text', label: 'Nombre' },
    { key: 'monto', type: 'money', label: 'Monto' },
    { key: 'soporte', type: 'file', label: 'Soporte' },
  ],
  stages: [
    {
      key: 'inicio',
      name: 'Inicio',
      type: 'form',
      start: true,
      assignee: role,
      form: { fields: ['nombre', 'monto'] },
      transitions: [{ to: 'fin', on: 'submit' }],
      ...startExtra,
    },
    { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
  ],
  ...extra,
});
const codes = (d: any, ctx?: any) => validateWorkflowDefinition(d, ctx).errors.map((e) => e.code);
const collections = { contratos: [{ key: 'vence', type: 'date' }, { key: 'cliente', type: 'text' }] };

describe('P3 validator — webhook and email triggers (P3.1, P3.3)', () => {
  it('accepts one webhook and one email trigger with email tokens', () => {
    expect(
      codes(
        flow({
          triggers: [
            { kind: 'webhook' },
            { kind: 'email', map: { nombre: '{{email.from_name}} <{{email.from}}>' } },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it('rejects two webhooks, extra keys, unknown email tokens and an initiator start', () => {
    expect(codes(flow({ triggers: [{ kind: 'webhook' }, { kind: 'webhook' }] }))).toContain('SHAPE_INVALID');
    expect(codes(flow({ triggers: [{ kind: 'webhook', secret: 'x' }] }))).toContain('SHAPE_INVALID');
    expect(codes(flow({ triggers: [{ kind: 'email', map: { nombre: '{{email.cc}}' } }] }))).toContain(
      'TOKEN_UNKNOWN',
    );
    expect(
      codes(flow({ triggers: [{ kind: 'webhook' }] }, { assignee: { kind: 'initiator' } })),
    ).toContain('ASSIGNEE_NOT_ALLOWED');
  });
});

describe('P3 validator — record-date trigger and custom subject (P3.6)', () => {
  const subject = { type: 'custom_record', collection: 'contratos' };
  const trigger = { kind: 'record_date', field: 'vence', days_before: 30, map: { nombre: '{{record.cliente}} {{record.reference}}' } };

  it('accepts a date field of the collection with record tokens', () => {
    expect(codes(flow({ subject, triggers: [trigger] }), { collections })).toEqual([]);
    // Without the store context, shape-only.
    expect(codes(flow({ subject, triggers: [trigger] }))).toEqual([]);
  });

  it('rejects a non-date field, an unknown collection, days out of range and a flow without a collection', () => {
    expect(codes(flow({ subject, triggers: [{ ...trigger, field: 'cliente' }] }), { collections })).toContain(
      'TRIGGER_INVALID',
    );
    expect(
      codes(flow({ subject: { type: 'custom_record', collection: 'polizas' }, triggers: [trigger] }), { collections }),
    ).toContain('COLLECTION_UNKNOWN');
    expect(codes(flow({ subject, triggers: [{ ...trigger, days_before: 400 }] }))).toContain('TRIGGER_INVALID');
    expect(codes(flow({ triggers: [trigger] }))).toContain('TRIGGER_INVALID');
    expect(codes(flow({ subject: { type: 'supplier', collection: 'contratos' } }))).toContain('SHAPE_INVALID');
    expect(
      codes(flow({ subject, triggers: [{ ...trigger, map: { nombre: '{{record.otro}}' } }] }), { collections }),
    ).toContain('TOKEN_UNKNOWN');
  });

  it('rejects a second record-date trigger on the same field (one request per date)', () => {
    const twice = flow({ subject, triggers: [trigger, { ...trigger, days_before: 7 }] });
    const errors = validateWorkflowDefinition(twice, { collections }).errors;
    expect(errors).toEqual([
      expect.objectContaining({ code: 'TRIGGER_INVALID', path: 'triggers[1].field' }),
    ]);
    // Without the store context too.
    expect(codes(twice)).toEqual(['TRIGGER_INVALID']);
  });
});

describe('P3 validator — HTTP node, secrets and output (P3.2)', () => {
  const http = (over: Record<string, unknown> = {}) =>
    flow({}, {
      on_enter: [
        {
          action: 'vendix.http.request',
          map: {
            method: 'POST',
            url: 'https://api.example.com/v1/{{fields.nombre}}',
            headers: 'Authorization: Bearer {{secrets.CRM_TOKEN}}',
            body: '{"monto": "{{fields.monto}}"}',
            timeout_seconds: 10,
          },
          output: { nombre: 'body.data.name', monto: 'status' },
          ...over,
        },
      ],
    });

  it('accepts secrets in url/headers/body and a valid output', () => {
    expect(codes(http())).toEqual([]);
    expect(codes(http(), { secretNames: ['CRM_TOKEN'] })).toEqual([]);
  });

  it('rejects an unknown secret, a secret outside the HTTP inputs, bad output paths and fields, and a timeout above 30', () => {
    expect(codes(http(), { secretNames: [] })).toContain('SECRET_UNKNOWN');
    expect(
      codes(
        flow({}, {
          on_enter: [
            {
              action: 'vendix.email.send',
              map: { to: 'a@b.co', subject: 'Hola', body: '{{secrets.CRM_TOKEN}}' },
            },
          ],
        }),
      ),
    ).toContain('TOKEN_UNKNOWN');
    expect(codes(http({ output: { nombre: 'body..x' } }))).toContain('HTTP_OUTPUT_INVALID');
    expect(codes(http({ output: { soporte: 'body' } }))).toContain('FIELD_UNKNOWN');
    expect(
      codes(
        flow({}, {
          on_enter: [
            { action: 'vendix.email.send', map: { to: 'a@b.co', subject: 'x', body: 'y' }, output: { nombre: 'status' } },
          ],
        }),
      ),
    ).toContain('HTTP_OUTPUT_INVALID');
    expect(
      codes(
        http({
          map: { method: 'GET', url: 'https://x.co', timeout_seconds: 31 },
        }),
      ),
    ).toContain('MAP_INVALID');
  });
});

describe('QUI-1225 review r2 — named credentials (H3, H8)', () => {
  const step = (action: string, map: Record<string, unknown>) => flow({}, { on_enter: [{ action, map }] });
  const errs = (d: any, ctx?: any) => validateWorkflowDefinition(d, ctx).errors.map((e) => `${e.code} ${e.message}`);

  it('a credential or signing secret cannot come from a template (literal name only)', () => {
    const http = step('vendix.http.request', { method: 'GET', url: 'https://api.alegra.com/x', credential: '{{fields.nombre}}' });
    const hook = step('vendix.webhook.send', { url: 'https://hooks.example.com/x', signing_secret: '{{fields.nombre}}' });
    for (const d of [http, hook]) {
      expect(errs(d, { secretNames: ['FIRMA'], apiKeyNames: ['ALEGRA_KEY'] })).toEqual([
        expect.stringMatching(/^SECRET_UNKNOWN .*la credencial se elige por su nombre; no admite tokens/),
      ]);
    }
  });

  it('an API key with a literal http:// URL fails at publish; https and a templated URL pass', () => {
    const http = (url: string) => step('vendix.http.request', { method: 'GET', url, credential: 'ALEGRA_KEY' });
    const ctx = { apiKeyNames: ['ALEGRA_KEY'] };
    expect(errs(http('http://api.alegra.com/x'), ctx)).toEqual([
      expect.stringMatching(/^MAP_INVALID .*la credencial solo se envía por https/),
    ]);
    expect(errs(http('https://api.alegra.com/x'), ctx)).toEqual([]);
    expect(errs(http('{{fields.nombre}}'), ctx)).toEqual([]);
    // Without a credential http:// stays allowed (previous behaviour).
    expect(codes(step('vendix.http.request', { method: 'GET', url: 'http://api.example.com/x' }))).toEqual([]);
  });
});

describe('QUI-1225 validator — output of searches, stock and payment links', () => {
  const act = (action: string, map: Record<string, unknown>, output: Record<string, string>) =>
    flow({}, { on_enter: [{ action, map, output }] });

  it('a search saves count, ids, items and a column of the first row into declared fields', () => {
    expect(
      codes(act('vendix.customer.find', { search: 'ana' }, { monto: 'count', nombre: 'first.email' })),
    ).toEqual([]);
    expect(codes(act('vendix.product.find', { search: 'cafe' }, { nombre: 'items' }))).toEqual([]);
  });

  it('stock and payment link save their own paths only', () => {
    expect(codes(act('vendix.inventory.get_stock', { product_id: '7' }, { monto: 'available' }))).toEqual([]);
    expect(
      codes(act('vendix.payment_link.create', { name: 'Anticipo', amount: '1000' }, { nombre: 'url' })),
    ).toEqual([]);
    expect(codes(act('vendix.inventory.get_stock', { product_id: '7' }, { monto: 'body' }))).toContain(
      'HTTP_OUTPUT_INVALID',
    );
    expect(codes(act('vendix.customer.find', {}, { nombre: 'first.Email' }))).toContain('HTTP_OUTPUT_INVALID');
    expect(codes(act('vendix.customer.find', {}, { soporte: 'count' }))).toContain('FIELD_UNKNOWN');
  });

  it('an action without an output kind still rejects an output', () => {
    expect(codes(act('vendix.customer.add_note', { customer_id: '1', body: 'x' }, { nombre: 'count' }))).toContain(
      'HTTP_OUTPUT_INVALID',
    );
  });
});

describe('P3 validator — multi-step form, file size and external requirements (P3.4, P3.5)', () => {
  it('accepts steps that cover the form in order and files up to 100 MB', () => {
    const d = flow({}, {
      form: {
        fields: ['nombre', 'monto'],
        steps: [
          { title: 'Datos', fields: ['nombre'] },
          { title: 'Valor', fields: ['monto'] },
        ],
      },
      requirements: [{ kind: 'upload', key: 'rut', label: 'RUT actualizado', external: true, max_size_mb: 50 }],
    });
    d.fields[2].max_size_mb = 100;
    expect(codes(d)).toEqual([]);
  });

  it('rejects steps out of order, missing fields, empty steps and files above 100 MB', () => {
    const stepsOf = (steps: unknown) => flow({}, { form: { fields: ['nombre', 'monto'], steps } });
    expect(codes(stepsOf([{ title: 'A', fields: ['monto'] }, { title: 'B', fields: ['nombre'] }]))).toContain(
      'FORM_STEPS_INVALID',
    );
    expect(codes(stepsOf([{ title: 'A', fields: ['nombre'] }]))).toContain('FORM_STEPS_INVALID');
    expect(codes(stepsOf([{ title: 'A', fields: [] }]))).toContain('FORM_STEPS_INVALID');
    const big = flow();
    big.fields[2].max_size_mb = 101;
    expect(codes(big)).toContain('SHAPE_INVALID');
    expect(
      codes(flow({}, { requirements: [{ kind: 'upload', key: 'rut', label: 'RUT', external: 'si' }] })),
    ).toContain('REQUIREMENT_INVALID');
  });
});

describe('P3 connector registry (R6)', () => {
  it('every connector action exists in the action registry', () => {
    for (const spec of Object.values(WORKFLOW_CONNECTOR_CATALOG)) {
      for (const action of spec.actions) {
        expect(WORKFLOW_ACTION_CATALOG[action]).toBeDefined();
      }
    }
  });
});

describe('QUI-1225 (F6) validator — external connectors', () => {
  const step = (action: string, map: Record<string, unknown>, output?: Record<string, string>) =>
    flow({}, { on_enter: [{ action, map, ...(output ? { output } : {}) }] });
  const errs = (d: any, ctx?: any) => validateWorkflowDefinition(d, ctx).errors.map((e) => `${e.code} ${e.message}`);

  it('the credential of a connector is a stored API key chosen by name; empty is allowed (automatic)', () => {
    const tg = (credential?: string) =>
      step('vendix.telegram.send_message', { chat_id: '-100', text: 'Hola', ...(credential !== undefined ? { credential } : {}) });
    const ctx = { secretNames: ['FIRMA'], apiKeyNames: ['TELEGRAM_BOT'] };
    expect(errs(tg('TELEGRAM_BOT'), ctx)).toEqual([]);
    expect(errs(tg(), ctx)).toEqual([]);
    expect(errs(tg('FIRMA'), ctx)).toEqual([expect.stringMatching(/^SECRET_UNKNOWN /)]);
    expect(errs(tg('{{fields.nombre}}'), ctx)).toEqual([
      expect.stringMatching(/^SECRET_UNKNOWN .*no admite tokens/),
    ]);
  });

  it('SMTP needs its credential; Sheets, Resend/SendGrid validate their inputs', () => {
    expect(
      codes(step('vendix.smtp.send', { smtp_user: 'u', to: 'a@b.co', subject: 's', body: 'b' })),
    ).toContain('MAP_INVALID');
    expect(codes(step('vendix.google_sheets.append_row', { values: '{{fields.nombre}}' }))).toEqual([]);
    expect(
      codes(step('vendix.email_api.send', { provider: 'mailchimp', from: 'a@b.co', to: 'c@d.co', subject: 's', body: 'b' })),
    ).toContain('MAP_INVALID');
  });

  it('«Consultar pago de Wompi» saves status, paid, amount and transaction_id only', () => {
    expect(
      codes(step('vendix.wompi.payment_status', { payment_link_id: '9' }, { nombre: 'status', monto: 'amount' })),
    ).toEqual([]);
    expect(codes(step('vendix.wompi.payment_status', { payment_link_id: '9' }, { nombre: 'url' }))).toContain(
      'HTTP_OUTPUT_INVALID',
    );
  });
});

describe('QUI-1225 (F6, batch 2) validator — Alegra, Envía, Mercado Pago', () => {
  const step = (action: string, map: Record<string, unknown>, output?: Record<string, string>) =>
    flow({}, { on_enter: [{ action, map, ...(output ? { output } : {}) }] });
  const errs = (d: any, ctx?: any) => validateWorkflowDefinition(d, ctx).errors.map((e) => `${e.code} ${e.message}`);
  const shipment = {
    carrier: 'coordinadora',
    origin_name: 'Tienda',
    origin_phone: '3001234567',
    origin_street: 'Calle 1 # 2-3',
    origin_city: 'Bogotá',
    origin_state: 'DC',
    origin_postal_code: '110111',
    destination_name: '{{fields.nombre}}',
    destination_phone: '3007654321',
    destination_street: 'Carrera 4 # 5-6',
    destination_city: 'Medellín',
    destination_state: 'AN',
    destination_postal_code: '050001',
    weight_kg: '1.5',
  };

  it('their credential is a stored API key chosen by name; empty is allowed (automatic)', () => {
    const ctx = { secretNames: ['FIRMA'], apiKeyNames: ['ALEGRA'] };
    const alegra = (credential?: string) =>
      step('vendix.alegra.create_contact', {
        name: 'Ana',
        identification_type: 'CC',
        identification: '123',
        ...(credential !== undefined ? { credential } : {}),
      });
    expect(errs(alegra('ALEGRA'), ctx)).toEqual([]);
    expect(errs(alegra(), ctx)).toEqual([]);
    expect(errs(alegra('FIRMA'), ctx)).toEqual([expect.stringMatching(/^SECRET_UNKNOWN /)]);
    expect(
      errs(step('vendix.mercadopago.payment_link', { title: 'Pedido', amount: '1000', credential: 'FIRMA' }), ctx),
    ).toEqual([expect.stringMatching(/^SECRET_UNKNOWN /)]);
  });

  it('validates enums and required inputs', () => {
    expect(
      codes(step('vendix.alegra.create_contact', { name: 'Ana', identification_type: 'RUT', identification: '1' })),
    ).toContain('MAP_INVALID');
    expect(codes(step('vendix.alegra.create_invoice', { items: '5 | 1 | 1000', status: 'paid' }))).toContain(
      'MAP_INVALID',
    );
    expect(codes(step('vendix.envia.quote', shipment))).toEqual([]);
    expect(codes(step('vendix.envia.create_guide', { ...shipment, environment: 'test' }))).toContain('MAP_INVALID');
    const { carrier: _carrier, ...noCarrier } = shipment;
    expect(codes(step('vendix.envia.quote', noCarrier))).toContain('MAP_INVALID');
  });

  it('save only the paths of their output kind', () => {
    expect(
      codes(step('vendix.alegra.create_invoice', { items: '5 | 1 | 1000' }, { nombre: 'number', monto: 'total' })),
    ).toEqual([]);
    expect(codes(step('vendix.envia.quote', shipment, { monto: 'price', nombre: 'carrier' }))).toEqual([]);
    expect(codes(step('vendix.envia.create_guide', shipment, { nombre: 'tracking_number' }))).toEqual([]);
    expect(codes(step('vendix.envia.quote', shipment, { nombre: 'tracking_number' }))).toContain(
      'HTTP_OUTPUT_INVALID',
    );
    expect(
      codes(step('vendix.mercadopago.payment_status', { reference: 'r-1' }, { nombre: 'status', monto: 'amount' })),
    ).toEqual([]);
    expect(
      codes(step('vendix.mercadopago.payment_link', { title: 'Pedido', amount: '1000' }, { nombre: 'url' })),
    ).toEqual([]);
  });
});

describe('«Cobrar cartera» validator — the fixed payment method is one of the screen', () => {
  const collect = (payment_method: string) =>
    codes(
      flow(
        {},
        {
          on_enter: [
            {
              action: 'vendix.receivable.register_payment',
              map: { receivable_id: '31', amount: '50000', payment_method },
            },
          ],
        },
      ),
    );

  it.each(['Efectivo', 'transferencia', 'cheque', 'bank_transfer', '{{fields.nombre}}'])('«%s» is published', (method) => {
    expect(collect(method)).toEqual([]);
  });

  it.each(['', 'caja', 'Nequi'])('«%s» is not', (method) => {
    expect(collect(method)).toContain('MAP_INVALID');
  });
});
