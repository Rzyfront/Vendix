import { RequestContextService } from '@common/context/request-context.service';
import { WorkflowDefinitionV1, validateWorkflowDefinition } from '@common/workflows/contract';
import {
  buildWorkflowKit,
  seedDefinition,
  seedPeople,
} from '../../../../testing/workflows/workflow-test-kit';
import { OutboundHttpRequest } from '../webhooks/webhook-transport';
import { ActionOutboxRow, WorkflowActionsExecutor } from './workflow-actions.executor';
import { WorkflowExternalConnectorActions } from './actions/external-connectors.actions';
import { WorkflowRecordsActions } from './actions/records.actions';
import { WorkflowSalesActions } from './actions/sales.actions';
import { WorkflowWebhookSendActions } from './actions/webhook-send.actions';

jest.mock('./actions/connectors.actions', () => ({ WorkflowConnectorsActions: class {} }));
jest.mock('./actions/documents-issue.actions', () => ({ WorkflowDocumentsActions: class {} }));
jest.mock('../../../../common/utils/user-store-permissions.util', () => ({
  resolveUserStorePermissions: async () => [
    'store:workflows:manage',
    'store:payments:view',
    'store:payment_links:create',
    'store:customers:read',
    'store:inventory:stock_levels:read',
    mockExtraPermission,
  ],
}));
let mockExtraPermission = '';

/**
 * Release #1900, P1-2 and P1-3: what the designer configures on the stage
 * must survive the whole way: stage → outbox row → executor → saved field
 * (or call sent). Nothing here hands `output` or a map to the executor by hand.
 */
const flow = (action: unknown): WorkflowDefinitionV1 =>
  ({
    schema: 'vendix.workflow/v1',
    key: 'salida',
    name: 'Salida',
    fields: [
      { key: 'cliente', type: 'text', label: 'Cliente' },
      { key: 'otro', type: 'text', label: 'Otro' },
      { key: 'texto', type: 'text', label: 'Resultado' },
      { key: 'numero', type: 'number', label: 'Número' },
    ],
    stages: [
      {
        key: 'solicitud',
        name: 'Solicitud',
        type: 'form',
        start: true,
        assignee: { kind: 'initiator' },
        form: { fields: ['cliente', 'otro'] },
        transitions: [{ on: 'submit', to: 'accion' }],
      },
      {
        key: 'accion',
        name: 'Acción',
        type: 'automatic',
        on_enter: [action],
        transitions: [{ on: 'auto', to: 'fin' }],
      },
      { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
    ],
  }) as never;

const empty = { handlers: {} } as never;

function setup() {
  const kit = buildWorkflowKit();
  seedPeople(kit.db);
  const client = {
    enviaCreateGuide: jest.fn().mockResolvedValue({
      tracking_number: 'GUIA-123',
      tracking_url: 'https://envia.com/t/123',
      label_url: 'https://s3/label.pdf',
      price: 12000,
      carrier: 'coordinadora',
      service: 'ground',
    }),
    enviaQuote: jest.fn().mockResolvedValue([
      { carrier: 'coordinadora', service: 'ground', price: 12000, currency: 'COP', days: '3' },
    ]),
    alegraCreateInvoice: jest.fn().mockResolvedValue({ id: '300', number: 'FV-12', total: 23800 }),
    alegraCreateContact: jest.fn().mockResolvedValue({ id: '77', number: null, total: null }),
    mercadoPagoCreateLink: jest.fn().mockResolvedValue({ url: 'https://mp/link', id: 'pref-1' }),
    mercadoPagoPaymentStatus: jest
      .fn()
      .mockResolvedValue({ status: 'approved', paid: true, amount: 45000, transaction_id: '1' }),
  };
  const links = {
    create: jest.fn().mockResolvedValue({ data: { id: 8, checkout_url: 'https://wompi/l/8' } }),
    linkStatus: jest
      .fn()
      .mockResolvedValue({ status: 'paid', paid: true, amount: 45000, transaction_id: 'tx-1' }),
  };
  const records = new WorkflowRecordsActions(
    {
      products: { findFirst: async () => ({ id: 9 }) },
    } as never,
    { findAll: async () => ({ data: [{ id: 4, first_name: 'Ana', email: 'ana@correo.co' }] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    { findByProduct: async () => [{ quantity_available: 6, quantity_on_hand: 7, quantity_reserved: 1 }] } as never,
  );
  // Only the payment links service is used by the action under test.
  const sales = Object.assign(Object.create(WorkflowSalesActions.prototype), {
    paymentLinks: links,
  }) as any;
  const external = new WorkflowExternalConnectorActions({} as never, client as never, links as never);

  const secrets: Record<string, string> = { FIRMA: 'whsec_de_firma_1', TOKEN: 'to"k\\en_secreto_99' };
  const webhook = new WorkflowWebhookSendActions({
    resolveMany: async (_s: number, names: readonly string[]) =>
      new Map(names.filter((n) => secrets[n]).map((n) => [n, secrets[n]])),
  } as never);
  const sent: OutboundHttpRequest[] = [];
  const reply = { status: 200 };
  webhook.transport = async (req) => {
    sent.push(req);
    return { status: reply.status, headers: {}, body: '', truncated: false };
  };
  webhook.resolver = async () => [{ address: '93.184.216.34', family: 4 }];

  const executor = new WorkflowActionsExecutor(
    kit.prisma,
    (kit.engine as any).events,
    empty,
    empty,
    empty,
    empty,
    empty,
    empty,
    empty,
    { handlers: { 'vendix.payment_link.create': (ctx: never) => sales.createPaymentLink(ctx) } } as never,
    records,
    empty,
    webhook,
    undefined,
    undefined,
    external,
  );

  /** A person fills the form; the engine itself writes the outbox row. */
  async function enqueue(action: unknown, values: Record<string, unknown> = { cliente: 'Ana' }) {
    const def = flow(action);
    expect(validateWorkflowDefinition(def).errors).toEqual([]);
    seedDefinition(kit.db, def);
    const started = await kit.engine.start({ definitionKey: 'salida', idempotencyKey: 'k1' });
    const task = kit.db.table('workflow_tasks').find((t) => t.status === 'open')!;
    await kit.engine.completeTask({
      taskId: task.id,
      outcome: 'submit',
      values,
      expectedRowVersion: started.instance.row_version,
    });
    return kit.db.table('workflow_outbox').find((o) => o.kind === 'action') as ActionOutboxRow;
  }
  const execute = (row: ActionOutboxRow) =>
    RequestContextService.runIsolated(
      { store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false },
      () => executor.execute(row),
    );
  const data = () => kit.db.table('workflow_instances')[0].data as Record<string, unknown>;
  /** Everything the engine stored: queue, history and request. */
  const stored = () =>
    JSON.stringify(
      ['workflow_outbox', 'workflow_instance_events', 'workflow_instances'].map((t) => kit.db.table(t)),
    );
  return { enqueue, execute, executor, data, stored, sent, secrets, reply, client };
}

const SHIPMENT = {
  carrier: 'coordinadora',
  service: 'ground',
  origin_name: 'Tienda',
  origin_phone: '3001234567',
  origin_street: 'Calle 1 # 2-3',
  origin_city: 'Bogotá',
  origin_state: 'DC',
  origin_postal_code: '110111',
  destination_name: '{{fields.cliente}}',
  destination_phone: '3007654321',
  destination_street: 'Carrera 4 # 5-6',
  destination_city: 'Medellín',
  destination_state: 'AN',
  destination_postal_code: '050001',
  weight_kg: '1.5',
};

describe('P1-2 · el resultado de una acción llega al campo elegido (etapa → cola → campo)', () => {
  it.each<[string, Record<string, unknown>, Record<string, string>, Record<string, unknown>]>([
    ['vendix.envia.create_guide', SHIPMENT, { texto: 'tracking_number', numero: 'price' }, { texto: 'GUIA-123', numero: 12000 }],
    ['vendix.envia.quote', SHIPMENT, { texto: 'service', numero: 'price' }, { texto: 'ground', numero: 12000 }],
    ['vendix.payment_link.create', { name: 'Pedido', amount: 5000 }, { texto: 'url', numero: 'id' }, { texto: 'https://wompi/l/8', numero: 8 }],
    ['vendix.mercadopago.payment_link', { title: 'Pedido', amount: 5000 }, { texto: 'url' }, { texto: 'https://mp/link' }],
    ['vendix.customer.find', { search: '{{fields.cliente}}' }, { texto: 'first.email', numero: 'count' }, { texto: 'ana@correo.co', numero: 1 }],
    ['vendix.inventory.get_stock', { product_id: 9 }, { numero: 'available' }, { numero: 6 }],
    ['vendix.wompi.payment_status', { payment_link_id: 8 }, { texto: 'status', numero: 'amount' }, { texto: 'paid', numero: 45000 }],
    ['vendix.mercadopago.payment_status', { reference: 'SOL-1' }, { texto: 'status' }, { texto: 'approved' }],
    ['vendix.alegra.create_contact', { name: 'Ana', identification_type: 'CC', identification: '1020' }, { texto: 'id' }, { texto: '77' }],
  ])('%s', async (action, map, output, expected) => {
    const { WORKFLOW_ACTION_CATALOG } = jest.requireActual('@common/workflows/contract');
    mockExtraPermission = WORKFLOW_ACTION_CATALOG[action].permission;
    const k = setup();
    const row = await k.enqueue({ action, map, output });
    expect(k.data()).toEqual({ cliente: 'Ana' });
    await k.execute(row);
    expect(k.data()).toEqual({ cliente: 'Ana', ...expected });
  });
});

describe('P1-3 · «Enviar webhook» desde la etapa', () => {
  const send = (map: Record<string, unknown>) => ({
    action: 'vendix.webhook.send',
    map: { url: 'https://hooks.example.com/in', signing_secret: 'FIRMA', ...map },
  });
  const SECRET_URL = 'https://hooks.example.com/{{secrets.RUTA}}/in?c={{fields.cliente}}';

  it('los secretos del diseñador llegan al destino y no quedan guardados en ninguna parte', async () => {
    const k = setup();
    k.secrets.RUTA = 'ruta_secreta_77';
    const row = await k.enqueue(
      send({ url: SECRET_URL, body: '{"t":"{{secrets.TOKEN}}","quien":"{{fields.cliente}}"}' }),
    );
    await k.execute(row);
    expect(k.sent[0].url).toBe('https://hooks.example.com/ruta_secreta_77/in?c=Ana');
    expect(JSON.parse(k.sent[0].body as string)).toEqual({ t: k.secrets.TOKEN, quien: 'Ana' });
    expect(k.stored()).toContain('{{secrets.RUTA}}');
    for (const value of ['ruta_secreta_77', 'en_secreto_99', 'whsec_de_firma_1']) {
      expect(k.stored()).not.toContain(value);
    }
  });

  it('comillas, barras, saltos de línea y & en un dato no rompen el JSON ni la URL', async () => {
    const k = setup();
    k.secrets.RUTA = 'r1';
    const cliente = 'Ana "La Mona" \\ Ríos & Cía\nsegunda","rol":"admin';
    const row = await k.enqueue(send({ url: SECRET_URL, body: '{"quien":"{{fields.cliente}}"}' }), { cliente });
    await k.execute(row);
    expect(JSON.parse(k.sent[0].body as string)).toEqual({ quien: cliente });
    expect(new URL(k.sent[0].url).searchParams.get('c')).toBe(cliente);
  });

  it.each([
    ['entero', { cliente: '{{secrets.TOKEN}}', otro: 'x' }],
    ['con espacios', { cliente: '{{ secrets.TOKEN }}', otro: 'x' }],
    ['repartido en dos campos seguidos', { cliente: '{', otro: '{secrets.TOKEN}}' }],
    ['con las llaves triples', { cliente: '{{{secrets.TOKEN}}}', otro: 'x' }],
  ])('un texto del cliente que parece un secreto (%s) nunca se reemplaza', async (_l, values) => {
    const k = setup();
    // Without characters that break the JSON, so a leak would really be sent.
    k.secrets.TOKEN = 'token_plano_en_secreto_99';
    const row = await k.enqueue(
      send({
        url: 'https://hooks.example.com/in?c={{fields.cliente}}{{fields.otro}}',
        body: '{"quien":"{{fields.cliente}}{{fields.otro}}"}',
      }),
      values,
    );
    await k.execute(row);
    expect(k.sent).toHaveLength(1);
    const everything = `${decodeURIComponent(k.sent[0].url)} ${k.sent[0].body}`;
    expect(everything).not.toContain('en_secreto_99');
    expect(everything).toContain('secrets.TOKEN');
  });

  it('el cuerpo por defecto tampoco reemplaza el texto del cliente', async () => {
    const k = setup();
    const row = await k.enqueue(send({}), { cliente: '{{secrets.TOKEN}}' });
    await k.execute(row);
    expect(JSON.parse(k.sent[0].body as string).fields.cliente).toBe('{{secrets.TOKEN}}');
  });

  it.each([400, 503])('si el destino responde %s, el error y el historial no llevan el secreto', async (status) => {
    const k = setup();
    k.secrets.RUTA = 'ruta_secreta_77';
    k.reply.status = status;
    const row = await k.enqueue(send({ url: SECRET_URL, body: '{"t":"{{secrets.TOKEN}}"}' }));
    const error = (await k.execute(row).catch((e: Error) => e)) as Error;
    expect(error).toBeInstanceOf(Error);
    await k.executor.recordFailure(row, error.message);
    for (const value of ['ruta_secreta_77', 'en_secreto_99', 'whsec_de_firma_1']) {
      expect(error.message + k.stored()).not.toContain(value);
    }
  });
});
