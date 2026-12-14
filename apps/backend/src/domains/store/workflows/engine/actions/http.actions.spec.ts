import { WorkflowInstanceRow } from '../workflow-engine.types';
import { OutboundHttpRequest, OutboundTimeoutError } from '../../webhooks/webhook-transport';
import {
  HTTP_MAX_RESPONSE_BYTES,
  HttpCallError,
  WorkflowHttpActions,
  mapResponseOutput,
  maskSecrets,
} from './http.actions';
import { WorkflowActionContext, WorkflowActionInputError } from './workflow-action.types';

const PUBLIC_URL = 'https://api.example.com/v1/clients';
const SECRET_VALUE = 'tok_live_9f8e7d6c5b4a';

interface FakeCredential {
  kind: 'secret' | 'api_key';
  value: string;
  meta: { placement: 'header' | 'bearer' | 'query'; param_name?: string; allowed_host: string } | null;
}

function build(
  opts: {
    secrets?: Record<string, string>;
    resolver?: Record<string, string[]>;
    credentials?: Record<string, FakeCredential>;
  } = {},
) {
  const secrets = {
    resolveMany: jest.fn(async (_store: number, names: readonly string[]) => {
      const out = new Map<string, string>();
      for (const n of names) if (opts.secrets?.[n] !== undefined) out.set(n, opts.secrets[n]);
      return out;
    }),
    resolveCredential: jest.fn(async (_store: number, name: string) => {
      const c = opts.credentials?.[name];
      return c ? { name, ...c } : null;
    }),
  };
  const actions = new WorkflowHttpActions(secrets as never);
  const sent: OutboundHttpRequest[] = [];
  const reply = {
    status: 200,
    headers: { 'content-type': 'application/json', 'x-request-id': 'r-1' } as Record<string, string>,
    body: JSON.stringify({ id: 'crm-77', items: [{ name: 'Ana' }], total: '12.5' }),
    truncated: false,
  };
  actions.transport = jest.fn(async (req: OutboundHttpRequest) => {
    sent.push(req);
    return { ...reply };
  });
  const table = opts.resolver ?? {};
  actions.resolver = async (host) => {
    const addrs = table[host] ?? ['93.184.216.34'];
    return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  return { actions, secrets, sent, reply };
}

const ctx = (map: Record<string, unknown>, output?: Record<string, string>): WorkflowActionContext => ({
  instance: { store_id: 1, organization_id: 1 } as WorkflowInstanceRow,
  map,
  ...(output ? { output } : {}),
  actingUserId: 1,
  permissions: [],
  asPublisher: (fn) => fn(),
});

const call = (b: ReturnType<typeof build>, map: Record<string, unknown>, output?: Record<string, string>) =>
  b.actions.handlers['vendix.http.request']!(ctx({ method: 'POST', url: PUBLIC_URL, ...map }, output));

describe('vendix.http.request', () => {
  it('resuelve {{secrets.NAME}} al ejecutar y lo manda en el encabezado, no antes', async () => {
    const b = build({ secrets: { CRM_TOKEN: SECRET_VALUE } });
    await call(b, {
      headers: 'Authorization: Bearer {{secrets.CRM_TOKEN}}\nX-Source: vendix',
      body: '{"name":"Ana"}',
    });
    expect(b.secrets.resolveMany).toHaveBeenCalledWith(1, ['CRM_TOKEN']);
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]).toMatchObject({
      method: 'POST',
      url: PUBLIC_URL,
      body: '{"name":"Ana"}',
      timeoutMs: 10_000,
      maxResponseBytes: HTTP_MAX_RESPONSE_BYTES,
    });
    expect(b.sent[0].headers).toMatchObject({
      Authorization: `Bearer ${SECRET_VALUE}`,
      'X-Source': 'vendix',
      'Content-Type': 'application/json',
    });
  });

  it('un secreto que no existe falla sin reintento y con un mensaje claro', async () => {
    const b = build({ secrets: {} });
    const p = call(b, { headers: 'Authorization: Bearer {{secrets.NOPE}}' });
    await expect(p).rejects.toBeInstanceOf(WorkflowActionInputError);
    await expect(p).rejects.toThrow('El secreto "NOPE" no existe');
    expect(b.sent).toHaveLength(0);
  });

  it.each([
    ['127.0.0.1', 'http://127.0.0.1/admin'],
    ['red 10.x', 'http://10.1.2.3/'],
    ['metadatos IPv4', 'http://169.254.169.254/latest/meta-data'],
    ['metadatos IPv6', 'http://[fd00:ec2::254]/'],
    ['localhost', 'https://localhost/'],
  ])('bloquea %s sin llamar al transporte', async (_n, url) => {
    const b = build();
    const p = call(b, { url });
    await expect(p).rejects.toBeInstanceOf(WorkflowActionInputError);
    await expect(p).rejects.toThrow(/Destino (bloqueado|no permitido)/);
    expect(b.sent).toHaveLength(0);
  });

  it('bloquea un nombre que resuelve a una IP privada', async () => {
    const b = build({ resolver: { 'evil.example.com': ['93.184.216.34', '10.0.0.5'] } });
    await expect(call(b, { url: 'https://evil.example.com/x' })).rejects.toThrow(
      'Destino bloqueado: dirección privada o de metadatos',
    );
    expect(b.sent).toHaveLength(0);
  });

  it('permite http solo hacia direcciones públicas', async () => {
    const b = build();
    await call(b, { url: 'http://api.example.com/ping' });
    expect(b.sent[0].url).toBe('http://api.example.com/ping');
  });

  it('rechaza inyección de encabezados y los encabezados reservados', async () => {
    const b = build({ secrets: { T: 'abc\r\nX-Evil: 1' } });
    await expect(call(b, { headers: 'X-A: 1\nHost: evil.com' })).rejects.toThrow(/Host/);
    await expect(call(b, { headers: 'Content-Length: 5' })).rejects.toThrow(/Content-Length/);
    await expect(call(b, { headers: 'Transfer-Encoding: chunked' })).rejects.toThrow(/Transfer-Encoding/);
    await expect(call(b, { headers: 'Connection: keep-alive' })).rejects.toThrow(/Connection/);
    await expect(call(b, { headers: 'X-A: uno\rdos' })).rejects.toThrow(/control/);
    await expect(call(b, { headers: 'X-Token: {{secrets.T}}' })).rejects.toThrow(/control/);
    await expect(call(b, { headers: 'sin dos puntos' })).rejects.toThrow(/no válido/);
    expect(b.sent).toHaveLength(0);
  });

  it('5xx, 429 y red son reintentables; 4xx y redirecciones no', async () => {
    const b = build();
    for (const status of [500, 503, 429]) {
      b.actions.transport = jest.fn(async () => ({ status, headers: {}, body: '', truncated: false }));
      const e = await call(b, {}).catch((x) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(WorkflowActionInputError);
    }
    for (const status of [400, 401, 404, 422, 302]) {
      b.actions.transport = jest.fn(async () => ({ status, headers: {}, body: '', truncated: false }));
      await expect(call(b, {})).rejects.toBeInstanceOf(WorkflowActionInputError);
    }
    b.actions.transport = jest.fn(async () => {
      throw Object.assign(new Error('boom'), { code: 'ECONNRESET' });
    });
    const net = await call(b, {}).catch((x) => x);
    expect(net).not.toBeInstanceOf(WorkflowActionInputError);
    expect(net.message).toContain('ECONNRESET');
  });

  it('el tiempo máximo: 10 s por defecto, hasta 30 s, y un tiempo agotado se reintenta', async () => {
    const b = build();
    await call(b, { timeout_seconds: '25' });
    expect(b.sent[0].timeoutMs).toBe(25_000);
    await expect(call(b, { timeout_seconds: '31' })).rejects.toBeInstanceOf(WorkflowActionInputError);
    b.actions.transport = jest.fn(async () => {
      throw new OutboundTimeoutError(10);
    });
    const e = await call(b, {}).catch((x) => x);
    expect(e).not.toBeInstanceOf(WorkflowActionInputError);
    expect(e.message).toBe('El servicio no respondió en 10 segundos.');
  });

  it('GET con cuerpo se rechaza (nada se descarta en silencio)', async () => {
    const b = build();
    await expect(call(b, { method: 'GET', body: 'x' })).rejects.toThrow(/GET no lleva cuerpo/);
  });

  it('devuelve los campos mapeados de la respuesta (status, body.ruta, headers) y nada más', async () => {
    const b = build();
    const res = await call(b, {}, {
      crm_id: 'body.id',
      first: 'body.items.0.name',
      total: 'body.total',
      http_status: 'status',
      req: 'headers.x-request-id',
      missing: 'body.nope.deep',
    });
    expect(res.record_id).toBeNull();
    expect(res.fields).toEqual({
      crm_id: 'crm-77',
      first: 'Ana',
      total: '12.5',
      http_status: 200,
      req: 'r-1',
    });
  });

  it('manda Idempotency-Key con la fila del outbox (igual en cada reintento) y respeta la del flujo', async () => {
    const b = build();
    const withRow = (map: Record<string, unknown>) =>
      b.actions.handlers['vendix.http.request']!({
        ...ctx({ method: 'POST', url: PUBLIC_URL, ...map }),
        outboxId: 42,
      });
    await withRow({});
    await withRow({});
    expect(b.sent.map((r) => r.headers['Idempotency-Key'])).toEqual(['wf-42', 'wf-42']);
    await withRow({ headers: 'idempotency-key: mia' });
    expect(b.sent[2].headers).toMatchObject({ 'idempotency-key': 'mia' });
    expect(b.sent[2].headers).not.toHaveProperty('Idempotency-Key');
    // "Probar esta acción" has no outbox row: no key.
    await b.actions.perform(1, { method: 'POST', url: PUBLIC_URL });
    expect(b.sent[3].headers).not.toHaveProperty('Idempotency-Key');
  });

  it('enmascara un secreto que el destino devuelve en un encabezado', async () => {
    const b = build({ secrets: { CRM_TOKEN: SECRET_VALUE } });
    b.reply.headers = { 'x-echo': `Bearer ${SECRET_VALUE}` };
    const map = { method: 'POST', url: PUBLIC_URL, headers: 'Authorization: Bearer {{secrets.CRM_TOKEN}}' };
    const res = await b.actions.handlers['vendix.http.request']!(ctx(map, { eco: 'headers.x-echo' }));
    expect(res.fields).toEqual({ eco: 'Bearer ••••' });
    const outcome = await b.actions.perform(1, map);
    expect(JSON.stringify(outcome.headers)).not.toContain(SECRET_VALUE);
  });

  it('un cuerpo que no es JSON solo se puede mapear entero', () => {
    const res = { status: 200, headers: {}, body: 'OK plano' };
    expect(mapResponseOutput({ a: 'body', b: 'body.x' }, res)).toEqual({ a: 'OK plano' });
  });

  it('HttpCallError conserva su tipo para "Probar esta acción"', async () => {
    const b = build();
    const e = await b.actions.perform(1, { method: 'GET', url: 'http://127.0.0.1/' }).catch((x) => x);
    expect(e).toBeInstanceOf(HttpCallError);
    expect(e.kind).toBe('blocked');
    expect(e.retryable).toBe(false);
  });

  describe('P7.1 plan limit and secret.used audit', () => {
    const withExtras = (opts: {
      allowed?: boolean;
      secrets?: Record<string, string>;
      auditFails?: boolean;
    }) => {
      const b = build({ secrets: opts.secrets });
      const consume = jest.fn(async () => ({
        metric: 'monthly_http_calls',
        allowed: opts.allowed !== false,
        used: 3,
        cap: 3,
        period: '2026-11',
      }));
      const refusal = jest.fn((use: any) => {
        const { VendixHttpException, ErrorCodes } = require('@common/errors');
        return new VendixHttpException(
          ErrorCodes.WORKFLOW_PLAN_LIMIT_REACHED,
          'Llegaste al límite de llamadas HTTP de tu plan (3 de 3 este mes).',
          { limit: 'monthly_http_calls', used: use.used, cap: use.cap, period: use.period },
        );
      });
      const recordNow = jest.fn(async () => {
        if (opts.auditFails) throw new Error('audit down');
      });
      (b.actions as any).limits = { consume, refusal };
      (b.actions as any).audit = { recordNow };
      return { ...b, consume, refusal, recordNow };
    };

    it('counts one HTTP call per perform and sends it while under the cap', async () => {
      const b = withExtras({});
      await b.actions.perform(1, { method: 'GET', url: PUBLIC_URL });
      expect(b.consume).toHaveBeenCalledWith(1, 'monthly_http_calls');
      expect(b.sent).toHaveLength(1);
      expect(b.recordNow).not.toHaveBeenCalled();
    });

    it('past the cap perform throws WORKFLOW_PLAN_LIMIT_REACHED and nothing leaves', async () => {
      const b = withExtras({ allowed: false });
      const e = await b.actions.perform(1, { method: 'GET', url: PUBLIC_URL }).catch((x) => x);
      expect(e.errorCode).toBe('WORKFLOW_PLAN_LIMIT_REACHED');
      expect(b.sent).toHaveLength(0);
    });

    it('a blocked URL is refused before the call is counted', async () => {
      const b = withExtras({});
      await b.actions.perform(1, { method: 'GET', url: 'http://127.0.0.1/' }).catch(() => undefined);
      expect(b.consume).not.toHaveBeenCalled();
    });

    it('the action handler turns the refusal into a plain input error with the resume hint', async () => {
      const b = withExtras({ allowed: false });
      const e = await call(b, {}).catch((x) => x);
      expect(e).toBeInstanceOf(WorkflowActionInputError);
      expect(e.message).toContain('Llegaste al límite de llamadas HTTP de tu plan (3 de 3 este mes).');
      expect(e.message).toContain('próximo mes');
    });

    it('records secret.used with the names only, never the value', async () => {
      const b = withExtras({ secrets: { CRM_TOKEN: SECRET_VALUE, OTHER: 'zzz-secret' } });
      await b.actions.perform(1, {
        method: 'POST',
        url: PUBLIC_URL,
        headers: 'Authorization: Bearer {{secrets.CRM_TOKEN}}\nX-K: {{secrets.OTHER}}',
      });
      expect(b.recordNow).toHaveBeenCalledTimes(1);
      const arg = (b.recordNow.mock.calls[0] as any[])[0];
      expect(arg).toMatchObject({
        action: 'secret.used',
        target_type: 'secret',
        details: { names: ['CRM_TOKEN', 'OTHER'], method: 'POST', host: 'api.example.com' },
      });
      expect(JSON.stringify(arg)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(arg)).not.toContain('zzz-secret');
    });

    it('a call without secrets writes no audit row', async () => {
      const b = withExtras({});
      await b.actions.perform(1, { method: 'GET', url: PUBLIC_URL });
      expect(b.recordNow).not.toHaveBeenCalled();
    });

    it('fail-closed: when the audit cannot be written the call is never sent', async () => {
      const b = withExtras({ secrets: { CRM_TOKEN: SECRET_VALUE }, auditFails: true });
      await expect(
        b.actions.perform(1, {
          method: 'GET',
          url: PUBLIC_URL,
          headers: 'Authorization: Bearer {{secrets.CRM_TOKEN}}',
        }),
      ).rejects.toThrow();
      expect(b.sent).toHaveLength(0);
    });
  });
});

describe('vendix.http.request con credencial (API key)', () => {
  const KEY = 'sk_live_abcdef123456';
  const cred = (
    meta: FakeCredential['meta'],
    kind: FakeCredential['kind'] = 'api_key',
  ): Record<string, FakeCredential> => ({ CRM_KEY: { kind, value: KEY, meta } });
  const withCred = (map: Record<string, unknown> = {}) => ({ credential: 'CRM_KEY', ...map });

  it('header: la manda con el nombre configurado', async () => {
    const b = build({ credentials: cred({ placement: 'header', param_name: 'X-Api-Key', allowed_host: 'example.com' }) });
    await call(b, withCred({ url: 'https://api.example.com/v1' }));
    expect(b.secrets.resolveCredential).toHaveBeenCalledWith(1, 'CRM_KEY');
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0].headers['X-Api-Key']).toBe(KEY);
  });

  it('bearer: Authorization reemplaza el del flujo', async () => {
    const b = build({ credentials: cred({ placement: 'bearer', allowed_host: 'api.example.com' }) });
    await call(b, withCred({ headers: 'authorization: Bearer otro' }));
    expect(b.sent[0].headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(Object.keys(b.sent[0].headers).filter((h) => h.toLowerCase() === 'authorization')).toHaveLength(1);
  });

  it('query: la agrega a la URL codificada', async () => {
    const b = build({
      credentials: { CRM_KEY: { kind: 'api_key', value: 'a b&c=d', meta: { placement: 'query', param_name: 'api_key', allowed_host: 'api.example.com' } } },
    });
    await call(b, withCred({ url: `${PUBLIC_URL}?page=2` }));
    const sent = new URL(b.sent[0].url);
    expect(sent.searchParams.get('page')).toBe('2');
    expect(sent.searchParams.get('api_key')).toBe('a b&c=d');
    expect(b.sent[0].url).toContain('api_key=a+b%26c%3Dd');
  });

  it('query: las dos formas codificadas de la clave quedan enmascaradas', async () => {
    const b = build({
      credentials: { CRM_KEY: { kind: 'api_key', value: 'a b!c', meta: { placement: 'query', param_name: 'k', allowed_host: 'api.example.com' } } },
    });
    const out = await b.actions.perform(1, { method: 'GET', url: PUBLIC_URL, credential: 'CRM_KEY' });
    expect(out.secretValues).toEqual(expect.arrayContaining(['a b!c', 'a%20b!c', 'a+b%21c']));
  });

  it('header: un encabezado reservado (Host) se rechaza sin llamar', async () => {
    const b = build({ credentials: cred({ placement: 'header', param_name: 'Host', allowed_host: 'example.com' }) });
    await expect(call(b, withCred({ url: 'https://api.example.com/v1' }))).rejects.toThrow('encabezado reservado');
    expect(b.sent).toHaveLength(0);
  });

  it('un subdominio del dominio permitido es válido', async () => {
    const b = build({ credentials: cred({ placement: 'bearer', allowed_host: 'example.com' }) });
    await call(b, withCred({ url: 'https://eu.api.example.com/x' }));
    expect(b.sent).toHaveLength(1);
  });

  it('otro dominio se rechaza sin llamar y sin filtrar la clave', async () => {
    const b = build({ credentials: cred({ placement: 'bearer', allowed_host: 'other.com' }) });
    const p = call(b, withCred());
    await expect(p).rejects.toBeInstanceOf(WorkflowActionInputError);
    await expect(p).rejects.toThrow('solo se puede enviar a other.com');
    await expect(p).rejects.not.toThrow(KEY);
    expect(b.sent).toHaveLength(0);
  });

  it('review r2 H3: por http:// la clave no sale (ni en el dominio permitido)', async () => {
    const b = build({ credentials: cred({ placement: 'bearer', allowed_host: 'example.com' }) });
    const p = call(b, withCred({ url: 'http://api.example.com/x' }));
    await expect(p).rejects.toBeInstanceOf(WorkflowActionInputError);
    await expect(p).rejects.toThrow('La credencial "CRM_KEY" solo se envía por https.');
    await expect(p).rejects.not.toThrow(KEY);
    expect(b.sent).toHaveLength(0);
  });

  it('un dominio parecido (evilapi.com vs api.com) se rechaza', async () => {
    const b = build({ credentials: cred({ placement: 'bearer', allowed_host: 'api.com' }) });
    await expect(call(b, withCred({ url: 'https://evilapi.com/x' }))).rejects.toBeInstanceOf(
      WorkflowActionInputError,
    );
    await expect(call(b, withCred({ url: 'https://api.com.evil.io/x' }))).rejects.toBeInstanceOf(
      WorkflowActionInputError,
    );
    expect(b.sent).toHaveLength(0);
  });

  it('una credencial inexistente o de tipo secret se rechaza', async () => {
    const none = build();
    await expect(call(none, withCred())).rejects.toThrow('La credencial "CRM_KEY" no existe');
    const plain = build({ credentials: cred(null, 'secret') });
    await expect(call(plain, withCred())).rejects.toThrow('no es una API key');
    expect(none.sent).toHaveLength(0);
    expect(plain.sent).toHaveLength(0);
  });

  it('el valor se enmascara en un error de red, en la respuesta y en los encabezados devueltos', async () => {
    const b = build({ credentials: cred({ placement: 'header', param_name: 'X-Api-Key', allowed_host: 'example.com' }) });
    b.actions.transport = jest.fn(async () => ({
      status: 200,
      headers: { 'x-echo': KEY },
      body: JSON.stringify({ echo: KEY }),
      truncated: false,
    }));
    const out = await b.actions.perform(1, { method: 'POST', url: PUBLIC_URL, credential: 'CRM_KEY' });
    expect(out.secretValues).toContain(KEY);
    expect(out.headers['x-echo']).not.toContain(KEY);
    const r = await call(b, withCred({}), { echo: 'body.echo' });
    expect(JSON.stringify(r)).not.toContain(KEY);

    b.actions.transport = jest.fn(async () => {
      throw Object.assign(new Error(`boom ${KEY}`), { code: `E_${KEY}` });
    });
    const err = await call(b, withCred()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(KEY);
  });

  it('un cuerpo cortado por tamaño que termina en el inicio de la clave lo enmascara; uno completo no (review r3 H3)', async () => {
    const b = build({ credentials: cred({ placement: 'header', param_name: 'X-Api-Key', allowed_host: 'example.com' }) });
    const head = KEY.slice(0, 6);
    b.actions.transport = jest.fn(async () => ({ status: 200, headers: {}, body: `ref ${head}`, truncated: true }));
    const cut = await call(b, withCred({}), { raw: 'body' });
    expect(JSON.stringify(cut)).not.toContain(head);
    b.actions.transport = jest.fn(async () => ({ status: 200, headers: {}, body: `ref ${head}`, truncated: false }));
    const whole = await call(b, withCred({}), { raw: 'body' });
    expect(JSON.stringify(whole)).toContain(`ref ${head}`);
  });

  it('sin credencial el comportamiento no cambia (no se consulta)', async () => {
    const b = build();
    await call(b, {});
    expect(b.secrets.resolveCredential).not.toHaveBeenCalled();
    expect(b.sent[0].headers.Authorization).toBeUndefined();
  });
});

describe('maskSecrets (review r2 H9)', () => {
  it('masks raw, URL-encoded (upper and lower hex), form-encoded and JSON-escaped forms', () => {
    const v = 'k/y "x"+z';
    const echoed = [
      v,
      encodeURIComponent(v),
      encodeURIComponent(v).replace(/%[0-9A-F]{2}/g, (h) => h.toLowerCase()),
      new URLSearchParams({ k: v }).toString().slice(2),
      JSON.stringify(v).slice(1, -1),
    ].join(' | ');
    expect(maskSecrets(echoed, [v])).toBe(['••••', '••••', '••••', '••••', '••••'].join(' | '));
  });

  it('masks the first characters of a value left at the end of a truncated body', () => {
    expect(maskSecrets('{"token":"sk_live_12', ['sk_live_123456'], true)).toBe('{"token":"••••');
    // Fewer than 4 characters of it, or text that is not its start, stay.
    expect(maskSecrets('total: sk_', ['sk_live_123456'], true)).toBe('total: sk_');
    expect(maskSecrets('end live_12', ['sk_live_123456'], true)).toBe('end live_12');
  });

  it('leaves a trailing prefix alone in text that was not cut (headers, errors, whole bodies) (review r3 H3)', () => {
    expect(maskSecrets('ref sk_live_12', ['sk_live_123456'])).toBe('ref sk_live_12');
    expect(maskSecrets('ref sk_live_12', ['sk_live_123456'], false)).toBe('ref sk_live_12');
    // The whole value is still masked anywhere.
    expect(maskSecrets('a sk_live_123456 b', ['sk_live_123456'])).toBe('a •••• b');
  });

  it('leaves values shorter than 4 characters alone (would garble ordinary text)', () => {
    expect(maskSecrets('abc abc', ['abc'])).toBe('abc abc');
  });
});
