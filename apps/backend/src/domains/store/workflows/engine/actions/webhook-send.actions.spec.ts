import { WorkflowInstanceRow } from '../workflow-engine.types';
import { OutboundHttpRequest, OutboundTimeoutError } from '../../webhooks/webhook-transport';
import {
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  verifySignatureHeader,
} from '../../webhooks/webhook-signature';
import { WorkflowWebhookSendActions } from './webhook-send.actions';
import { WorkflowActionContext, WorkflowActionInputError } from './workflow-action.types';

const URL_OK = 'https://hooks.example.com/in';
const KEY = 'whsec_super_secret_1';
const NOW = new Date('2027-04-03T12:00:00.000Z');

function build(secrets: Record<string, string> = { SIGN: KEY }) {
  const svc = {
    resolveMany: jest.fn(async (_s: number, names: readonly string[]) => {
      const out = new Map<string, string>();
      for (const n of names) if (secrets[n] !== undefined) out.set(n, secrets[n]);
      return out;
    }),
  };
  const actions = new WorkflowWebhookSendActions(svc as never);
  const sent: OutboundHttpRequest[] = [];
  let status = 200;
  actions.transport = jest.fn(async (req: OutboundHttpRequest) => {
    sent.push(req);
    return { status, headers: {}, body: '', truncated: false };
  });
  actions.resolver = async () => [{ address: '93.184.216.34', family: 4 }];
  actions.now = () => NOW;
  return { actions, sent, setStatus: (s: number) => (status = s) };
}

const instance = {
  id: 42,
  store_id: 1,
  organization_id: 1,
  reference: 'SOL-0042',
  title: 'Solicitud de Ana',
  data: { cliente: 'Ana', total: 1200 },
} as unknown as WorkflowInstanceRow;

const run = (b: ReturnType<typeof build>, map: Record<string, unknown>, outboxId?: number) =>
  b.actions.handlers['vendix.webhook.send']!({
    instance,
    map: { url: URL_OK, signing_secret: 'SIGN', ...map },
    actingUserId: 1,
    permissions: [],
    outboxId,
    asPublisher: (fn) => fn(),
  } as WorkflowActionContext);

describe('vendix.webhook.send', () => {
  it('envía el cuerpo por defecto firmado y verificable con el mismo helper', async () => {
    const b = build();
    const res = await run(b, {}, 77);
    expect(res).toEqual({ record_id: null });
    expect(b.sent).toHaveLength(1);
    const req = b.sent[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe(URL_OK);
    expect(JSON.parse(req.body as string)).toEqual({
      event: 'workflow.webhook',
      instance: { id: 42, reference: 'SOL-0042', title: 'Solicitud de Ana' },
      fields: { cliente: 'Ana', total: 1200 },
      sent_at: NOW.toISOString(),
    });
    expect(req.headers['Content-Type']).toBe('application/json');
    expect(req.headers[WEBHOOK_EVENT_HEADER]).toBe('workflow.webhook');
    expect(req.headers[WEBHOOK_DELIVERY_HEADER]).toBe('wf-77');
    const sig = req.headers[WEBHOOK_SIGNATURE_HEADER];
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(verifySignatureHeader(KEY, sig, req.body as string, { now: Math.floor(NOW.getTime() / 1000) })).toBe(true);
    expect(verifySignatureHeader('otra-clave', sig, req.body as string, { now: Math.floor(NOW.getTime() / 1000) })).toBe(false);
  });

  it('review r2 H13: sin fila de outbox (herramienta de IA) cada llamada lleva su propio id de entrega', async () => {
    const b = build();
    await run(b, {});
    await run(b, {});
    const [a, c] = b.sent.map((r) => r.headers[WEBHOOK_DELIVERY_HEADER]);
    expect(a).toMatch(/^wf-42-[0-9a-f-]{36}$/);
    expect(c).toMatch(/^wf-42-[0-9a-f-]{36}$/);
    expect(a).not.toBe(c);
  });

  it('un reintento lleva el mismo id de entrega', async () => {
    const b = build();
    await run(b, {}, 5);
    await run(b, {}, 5);
    expect(b.sent[0].headers[WEBHOOK_DELIVERY_HEADER]).toBe(b.sent[1].headers[WEBHOOK_DELIVERY_HEADER]);
  });

  it('usa el evento indicado y un cuerpo JSON propio (con {{secrets.X}} resuelto)', async () => {
    const b = build({ SIGN: KEY, TOK: 'tok_12345678' });
    await run(b, { event: 'pedido.listo', body: '{"a": 1, "t": "{{secrets.TOK}}"}' });
    const req = b.sent[0];
    expect(req.headers[WEBHOOK_EVENT_HEADER]).toBe('pedido.listo');
    expect(JSON.parse(req.body as string)).toEqual({ a: 1, t: 'tok_12345678' });
    expect(verifySignatureHeader(KEY, req.headers[WEBHOOK_SIGNATURE_HEADER], req.body as string, { now: Math.floor(NOW.getTime() / 1000) })).toBe(true);
  });

  it.each([['no es JSON', 'hola'], ['es un arreglo', '[1,2]'], ['es un número', '5']])(
    'un cuerpo que %s es un error de entrada y no se envía',
    async (_l, body) => {
      const b = build();
      await expect(run(b, { body })).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(b.sent).toHaveLength(0);
    },
  );

  it('un nombre de evento con espacios o saltos de línea se rechaza sin enviar', async () => {
    const b = build();
    await expect(run(b, { event: 'venta\r\nX-Otro: 1' })).rejects.toBeInstanceOf(WorkflowActionInputError);
    expect(b.sent).toHaveLength(0);
  });

  it('un secreto de firma que no existe se rechaza sin enviar', async () => {
    const b = build({});
    const p = run(b, {});
    await expect(p).rejects.toBeInstanceOf(WorkflowActionInputError);
    await expect(p).rejects.toThrow('El secreto "SIGN" no existe');
    expect(b.sent).toHaveLength(0);
  });

  it.each([
    ['IP privada', 'https://10.0.0.5/x'],
    ['metadatos', 'https://169.254.169.254/latest'],
    ['localhost', 'https://localhost/x'],
    ['http', 'http://hooks.example.com/in'],
  ])('destino bloqueado (%s): no se envía', async (_l, url) => {
    const b = build();
    await expect(run(b, { url })).rejects.toBeInstanceOf(WorkflowActionInputError);
    expect(b.sent).toHaveLength(0);
  });

  it('un nombre que resuelve a una IP privada se bloquea', async () => {
    const b = build();
    b.actions.resolver = async () => [{ address: '10.1.1.1', family: 4 }];
    await expect(run(b, {})).rejects.toBeInstanceOf(WorkflowActionInputError);
    expect(b.sent).toHaveLength(0);
  });

  it('4xx y redirección son permanentes; 5xx, 429 y red son reintentables', async () => {
    const b = build();
    for (const s of [400, 404, 302]) {
      b.setStatus(s);
      await expect(run(b, {})).rejects.toBeInstanceOf(WorkflowActionInputError);
    }
    for (const s of [500, 503, 429, 408]) {
      b.setStatus(s);
      const e = await run(b, {}).catch((x: Error) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(WorkflowActionInputError);
    }
    b.actions.transport = jest.fn(async () => {
      throw new OutboundTimeoutError(10);
    });
    const t = await run(b, {}).catch((x: Error) => x);
    expect(t).not.toBeInstanceOf(WorkflowActionInputError);
    b.actions.transport = jest.fn(async () => {
      throw Object.assign(new Error(KEY), { code: 'ECONNRESET' });
    });
    const n = await run(b, {}).catch((x: Error) => x);
    expect((n as Error).message).not.toContain(KEY);
    expect(n).not.toBeInstanceOf(WorkflowActionInputError);
  });
});
