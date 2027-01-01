import { createHash, randomBytes } from 'crypto';
import type { Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { OAuthClientProvider } from '@modelcontextprotocol/client';
import { AuditService } from '@common/audit/audit.service';
import { ResponseService } from '@common/responses/response.service';
import * as bcrypt from 'bcrypt';
import { json, NextFunction, Request, Response as Res, urlencoded } from 'express';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { EmailService } from '../../../../email/email.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  FakeRedis,
  LAURA,
  mcpWorld,
  ORG,
  STORE_A,
  STORE_B,
} from '../../../../testing/mcp/mcp-world';
import { ApiKeyAuthService } from '../../integrations/api-keys/api-key-auth.service';
import { StoreApiKeysService } from '../../integrations/api-keys/store-api-keys.service';
import { OrdersService } from '../../orders/orders.service';
import { SettingsService } from '../../settings/settings.service';
import { SubscriptionGateConfig } from '../../subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';
import { VexiConfirmationService } from '../../vexi/vexi-confirmation.service';
import { LateWithholdingService } from '../../withholding-tax/late-withholding.service';
import * as transport from '../../workflows/webhooks/webhook-transport';
import { McpActivityService } from '../activity/mcp-activity.service';
import { McpPrincipalService } from '../auth/mcp-principal.service';
import { McpChangeNoticesService } from '../changes/mcp-change-notices.service';
import { McpConfigService } from '../config/mcp-config.service';
import { McpChangesService } from '../changes/mcp-changes.service';
import { McpConnectionsService } from '../connections/mcp-connections.service';
import { McpLimitsService } from '../limits/mcp-limits.service';
import { MCP_CONSENT_VERSION, MCP_OAUTH_PER_MINUTE } from '../mcp.constants';
import { McpController } from '../mcp.controller';
import { McpToolsService } from '../mcp-tools.service';
import { McpSettingsService } from '../settings/mcp-settings.service';
import { McpAuthorizationController } from './mcp-authorization.controller';
import { McpAuthorizationService } from './mcp-authorization.service';
import { McpOauthService, mountMcpOauth } from './mcp-oauth.service';
import { McpOauthStore } from './mcp-oauth.store';

/**
 * QUI-1385 · Como dueño, quiero conectar ChatGPT o Claude iniciando sesión con
 * Vendix, sin copiar llaves, y elegir la tienda y qué autorizo. Corre el
 * servidor de verdad por HTTP, con el cliente oficial y un navegador simulado.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- respuestas JSON sueltas */
const PASSWORD = 'Clave#2026';
const CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';
const API = 'https://api.vendix.online';
const RESOURCE = `${API}/api/mcp`;
const DECISIONS = `${API}/api/ai-connections/authorizations`;

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
};

describe('conectar una IA iniciando sesión', () => {
  let world: ReturnType<typeof mcpWorld>;
  let app: INestApplication;
  let origin: string;
  let logs: string[];
  let urls: string[];
  let audit: { log: jest.Mock };
  let email: { sendEmail: jest.Mock };
  let redis: FakeRedis;
  let applied: jest.Mock;
  const before = { base: process.env.BASE_DOMAIN, secret: process.env.JWT_SECRET };

  beforeEach(async () => {
    process.env.BASE_DOMAIN = 'vendix.online';
    process.env.JWT_SECRET = 'spec-secret';
    logs = [];
    urls = [];
    const capture = (...parts: unknown[]) =>
      void logs.push(
        parts
          .map((p) => (p instanceof Error ? `${p.stack}` : typeof p === 'string' ? p : JSON.stringify(p)))
          .join(' '),
      );
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(capture);
    }
    for (const level of ['log', 'warn', 'error', 'info'] as const) {
      jest.spyOn(console, level).mockImplementation(capture);
    }

    world = mcpWorld();
    world.rows.users[0].password = await bcrypt.hash(PASSWORD, 4);
    audit = { log: jest.fn() };
    email = { sendEmail: jest.fn() };
    redis = new FakeRedis();
    applied = jest.fn(async () => JSON.stringify({ summary: 'Precio cambiado.' }));
    const confirmations = new VexiConfirmationService(redis as never);
    const registry = new AIToolRegistry(confirmations as never);
    registry.registerMany([
      {
        name: 'update_product_price',
        domain: 'products',
        description: 'Cambia el precio de un producto.',
        parameters: {
          type: 'object',
          properties: { product_id: { type: 'number' }, new_price: { type: 'number' } },
        },
        requiredPermissions: ['store:orders:read'],
        requiresConfirmation: true,
        preview: async (args) => ({
          status: 'ok',
          target: 'Café',
          changes: [{ field: 'base_price', label: 'Precio', from: 12000, to: args.new_price }],
        }),
        handler: applied,
      },
    ]);
    const settings = new McpSettingsService(world.prisma as never, audit as never);
    const module = await Test.createTestingModule({
      controllers: [McpController, McpAuthorizationController],
      providers: [
        McpPrincipalService,
        McpToolsService,
        McpLimitsService,
        McpActivityService,
        McpConnectionsService,
        McpChangesService,
        McpAuthorizationService,
        McpOauthService,
        McpOauthStore,
        ApiKeyAuthService,
        ResponseService,
        { provide: StoreApiKeysService, useValue: new StoreApiKeysService(world.prisma as never) },
        { provide: AIToolRegistry, useValue: registry },
        { provide: VexiConfirmationService, useValue: confirmations },
        { provide: McpChangeNoticesService, useValue: { pending: jest.fn() } },
        { provide: StorePrismaService, useValue: {} },
        {
          provide: McpConfigService,
          useValue: { registry: new AIToolRegistry({} as never) },
        },
        { provide: OrdersService, useValue: {} },
        { provide: LateWithholdingService, useValue: {} },
        { provide: SettingsService, useValue: { getStoreCurrency: async () => 'COP' } },
        { provide: GlobalPrismaService, useValue: world.prisma },
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: AuditService, useValue: audit },
        { provide: EmailService, useValue: email },
        { provide: McpSettingsService, useValue: settings },
        {
          provide: SubscriptionAccessService,
          useValue: { canUseModule: jest.fn(async () => ({ mode: 'allow' })) },
        },
        { provide: SubscriptionGateConfig, useValue: { isEnforce: () => true } },
      ],
    }).compile();
    app = module.createNestApplication({ bodyParser: false });
    app.use(json(), urlencoded({ extended: true }));
    mountMcpOauth(app);
    // La sesión de Vendix, que en la aplicación pone el guard global.
    app.use((req: Request, _res: Res, next: NextFunction) => {
      const session = req.headers['x-session'];
      if (typeof session !== 'string') return next();
      const [user, app_type] = session.split(':');
      RequestContextService.runIsolated(
        {
          user_id: Number(user),
          organization_id: ORG,
          app_type,
          permissions: [],
          is_super_admin: false,
          is_owner: false,
        } as never,
        next,
      );
    });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.listen(0, '127.0.0.1');
    const { port } = (app.getHttpServer() as HttpServer).address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
    process.env.BASE_DOMAIN = before.base;
    process.env.JWT_SECRET = before.secret;
    if (before.base === undefined) delete process.env.BASE_DOMAIN;
    if (before.secret === undefined) delete process.env.JWT_SECRET;
  });

  /** Como internet: `api.vendix.online` llega al servidor de la prueba. */
  const net = (url: string | URL, init: RequestInit = {}) => {
    const target = new URL(String(url));
    urls.push(target.href);
    if (target.origin !== API) throw new Error(`fuera de Vendix: ${target.origin}`);
    return fetch(`${origin}${target.pathname}${target.search}`, {
      redirect: 'manual',
      ...init,
    });
  };

  /** Un navegador con sus cookies, por ruta, y la sesión de una persona. */
  function browser(session = `${LAURA}:STORE_ADMIN`) {
    const jar: { name: string; value: string; path: string }[] = [];
    const go = async (url: string, init: RequestInit = {}) => {
      const { pathname } = new URL(url);
      const cookie = jar
        .filter(({ path }) => pathname === path || pathname.startsWith(path.replace(/\/?$/, '/')))
        .map(({ name, value }) => `${name}=${value}`)
        .join('; ');
      const response = await net(url, {
        ...init,
        headers: { ...(init.headers as object), ...(cookie ? { cookie } : {}) },
      });
      for (const line of response.headers.getSetCookie()) {
        const [pair, ...attributes] = line.split('; ');
        const at = pair.indexOf('=');
        const path = attributes.find((a) => /^path=/i.test(a))?.slice(5) ?? '/';
        const name = pair.slice(0, at);
        const old = jar.findIndex((c) => c.name === name && c.path === path);
        if (old >= 0) jar.splice(old, 1);
        if (pair.slice(at + 1)) jar.push({ name, value: pair.slice(at + 1), path });
      }
      return response;
    };
    const api = async (path: string, body?: object) => {
      const response = await go(`${DECISIONS}/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', 'x-session': session },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const data: any = await response.json();
      return { status: response.status, data: data.data, code: data.error_code };
    };
    return { go, api, jar };
  }

  const choice = (extra: object = {}) => ({
    store_id: STORE_A,
    personal_data: false,
    expires_in_days: 90,
    password: PASSWORD,
    consent_version: MCP_CONSENT_VERSION,
    ...extra,
  });

  const register = async (metadata: object = {}) => {
    const response = await net(`${API}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: [CALLBACK], ...metadata }),
    });
    return { status: response.status, body: (await response.json()) as any };
  };

  const authorizeUrl = (client_id: string, challenge: string | null, extra: object = {}) => {
    const params: Record<string, string | undefined> = {
      response_type: 'code',
      client_id,
      redirect_uri: CALLBACK,
      state: 'estado',
      resource: RESOURCE,
      ...(challenge ? { code_challenge: challenge, code_challenge_method: 'S256' } : {}),
      ...extra,
    };
    const url = new URL(`${API}/oauth/authorize`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    return url.href;
  };

  const token = async (body: Record<string, string>) => {
    const response = await net(`${API}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };

  const uidOf = (response: Response) =>
    /^https:\/\/vendix\.online\/auth\/conectar-ia\/([\w-]+)$/.exec(
      response.headers.get('location') ?? '',
    )?.[1] as string;

  /** Hasta la pantalla de Vendix. */
  async function start(who = browser()) {
    const { body } = await register();
    const { verifier, challenge } = pkce();
    const uid = uidOf(await who.go(authorizeUrl(body.client_id, challenge)));
    return { who, uid, verifier, client_id: body.client_id as string };
  }

  /** Hasta que el programa recibe su código. */
  async function approve(extra: object = {}) {
    const started = await start();
    const { data } = await started.who.api(`${started.uid}/approve`, choice(extra));
    const back = new URL(
      (await started.who.go(data.return_to)).headers.get('location') as string,
    );
    return { ...started, back, code: back.searchParams.get('code') as string };
  }

  const exchange = (grant: { code: string; verifier: string; client_id: string }, extra = {}) =>
    token({
      grant_type: 'authorization_code',
      code: grant.code,
      code_verifier: grant.verifier,
      client_id: grant.client_id,
      redirect_uri: CALLBACK,
      resource: RESOURCE,
      ...extra,
    });

  const refresh = (refresh_token: string, client_id: string) =>
    token({ grant_type: 'refresh_token', refresh_token, client_id, resource: RESOURCE });

  const ask = (bearer: string) =>
    net(RESOURCE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });

  /** Por qué se cerró, según el registro. */
  const closedBy = () =>
    audit.log.mock.calls
      .filter(([entry]) => entry.action === 'MCP_CONNECTION_REVOKED')
      .map(([entry]) => entry.newValues.by);

  /** Conexión completa, ya con su acceso. */
  async function connected(extra: object = {}) {
    const grant = await approve(extra);
    const { body } = await exchange(grant);
    return { ...grant, access: body.access_token as string, renew: body.refresh_token as string, body };
  }

  it('el cliente oficial descubre, registra, inicia sesión, consulta y queda en la lista', async () => {
    const who = browser();
    const saved: { info?: any; tokens?: any; verifier?: string; url?: URL } = {};
    const provider: OAuthClientProvider = {
      redirectUrl: CALLBACK,
      clientMetadata: { client_name: 'ChatGPT', redirect_uris: [CALLBACK] },
      state: () => 'estado',
      clientInformation: () => saved.info,
      saveClientInformation: (info) => void (saved.info = info),
      tokens: () => saved.tokens,
      saveTokens: (tokens) => void (saved.tokens = tokens),
      redirectToAuthorization: (url) => void (saved.url = url),
      saveCodeVerifier: (verifier) => void (saved.verifier = verifier),
      codeVerifier: () => saved.verifier as string,
    };
    const transport = () =>
      new StreamableHTTPClientTransport(new URL(RESOURCE), {
        authProvider: provider,
        fetch: net as never,
      });
    const first = transport();
    await expect(new Client({ name: 'p', version: '1' }).connect(first)).rejects.toThrow();

    const uid = uidOf(await who.go((saved.url as URL).href));
    const screen = await who.api(uid);
    expect(screen.data).toMatchObject({
      program: { name: 'ChatGPT', returns_to: 'chatgpt.com', known: true, local: false },
      user: { name: 'Laura Gómez', email: 'laura@tienda.co' },
      stores: [
        { id: STORE_A, name: 'Tienda A', changes_enabled: false },
        { id: STORE_B, name: 'Tienda B', changes_enabled: false },
      ],
      consent: { version: MCP_CONSENT_VERSION },
    });
    const { data } = await who.api(`${uid}/approve`, choice());
    const back = new URL((await who.go(data.return_to)).headers.get('location') as string);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get('state')).toBe('estado');
    expect(back.searchParams.get('iss')).toBe(API);

    await first.finishAuth(back.searchParams);
    const client = new Client({ name: 'p', version: '1' });
    await client.connect(transport());
    const result: any = await client.callTool({ name: 'vendix_mi_conexion', arguments: {} });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ tienda: 'Tienda A' });
    await client.close();

    expect(world.rows.store_api_keys).toEqual([
      expect.objectContaining({
        name: 'ChatGPT',
        auth_method: 'oauth',
        client_name: 'ChatGPT',
        store_id: STORE_A,
        acting_user_id: LAURA,
        scopes: ['mcp:read'],
        last_used_at: expect.any(Date),
      }),
    ]);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'MCP_CONNECTION_CREATED', storeId: STORE_A }),
    );
    expect(email.sendEmail).toHaveBeenCalledTimes(1);

    // Ni un valor secreto en la base, los registros o las direcciones.
    const secrets = [
      saved.tokens.access_token,
      saved.tokens.refresh_token,
      saved.verifier as string,
      PASSWORD,
    ];
    const code = back.searchParams.get('code') as string;
    const stored = JSON.stringify([world.rows, audit.log.mock.calls, email.sendEmail.mock.calls]);
    for (const secret of [...secrets, code]) {
      expect(secret).toBeTruthy();
      expect(stored).not.toContain(secret);
      expect(logs.join('\n')).not.toContain(secret);
      expect(urls.join('\n')).not.toContain(secret);
    }
  });

  it('las fichas públicas dicen solo lo que Vendix ofrece', async () => {
    const meta: any = await (await net(`${API}/.well-known/oauth-authorization-server`)).json();
    expect(meta).toMatchObject({
      issuer: API,
      authorization_endpoint: `${API}/oauth/authorize`,
      token_endpoint: `${API}/oauth/token`,
      registration_endpoint: `${API}/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp:read', 'mcp:personal_data', 'mcp:propose'],
      client_id_metadata_document_supported: true,
    });
    // Un encabezado ajeno no cambia a dónde se manda a la persona.
    const forged: any = await (
      await net(`${API}/.well-known/oauth-authorization-server`, {
        headers: { 'x-forwarded-host': 'malo.co', 'x-forwarded-proto': 'http' },
      })
    ).json();
    expect(forged).toEqual(meta);
    for (const path of ['', '/api/mcp']) {
      const response = await net(`${API}/.well-known/oauth-protected-resource${path}`);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(await response.json()).toMatchObject({
        resource: RESOURCE,
        authorization_servers: [API],
      });
    }
    const denied = await ask('nada');
    expect(denied.status).toBe(401);
    expect(denied.headers.get('www-authenticate')).toContain(
      `resource_metadata="${API}/.well-known/oauth-protected-resource/api/mcp"`,
    );
  });

  it('con la función apagada en Vendix, nada de esto existe', async () => {
    world.rows.platform_settings[0].value = { enabled: false };
    for (const path of ['/.well-known/oauth-authorization-server', '/oauth/authorize', '/.well-known/oauth-protected-resource']) {
      expect((await net(API + path)).status).toBe(404);
    }
    expect((await register()).status).toBe(404);
  });

  describe('la solicitud del programa', () => {
    it.each<[string, object, string | null]>([
      ['sin PKCE', {}, null],
      ['con PKCE sin cifrar', { code_challenge_method: 'plain' }, 'x'.repeat(43)],
      ['para otro servicio', { resource: 'https://otro.co/api' }, 'x'.repeat(43)],
      ['sin decir para qué servicio', { resource: undefined }, 'x'.repeat(43)],
      ['pidiendo el acceso en la dirección', { response_type: 'token' }, 'x'.repeat(43)],
      ['sin querer mostrar la pantalla', { prompt: 'none' }, 'x'.repeat(43)],
    ])('%s: vuelve con error y sin pantalla', async (_label, extra, challenge) => {
      const { body } = await register();
      const response = await browser().go(authorizeUrl(body.client_id, challenge, extra));
      const back = response.headers.get('location') as string;
      expect(back).toMatch(/^https:\/\/chatgpt\.com\/.*[?&#]error=/);
      expect(back).not.toMatch(/[?&#](code|access_token)=/);
    });

    it('con otra dirección de regreso no redirige a ninguna parte', async () => {
      const { body } = await register();
      for (const redirect_uri of ['https://malo.co/', `${CALLBACK}/otra`, `${CALLBACK}?x=1`]) {
        const response = await browser().go(
          authorizeUrl(body.client_id, pkce().challenge, { redirect_uri }),
        );
        expect(response.status).toBe(400);
        expect(response.headers.get('location')).toBeNull();
        expect(response.headers.get('x-frame-options')).toBe('DENY');
        expect(await response.text()).toContain('No se pudo conectar');
      }
    });

    it('un registro no deja secretos ni direcciones que no sean web', async () => {
      const { status, body } = await register({
        redirect_uris: ['cursor://volver', 'http://malo.co/', 'javascript:alert(1)', CALLBACK],
        token_endpoint_auth_method: 'client_secret_basic',
        grant_types: ['authorization_code', 'client_credentials'],
        logo_uri: 'https://malo.co/logo.png',
      });
      expect(status).toBe(201);
      expect(body.redirect_uris).toEqual([CALLBACK]);
      expect(body.token_endpoint_auth_method).toBe('none');
      expect(body).not.toHaveProperty('client_secret');
      expect(body).not.toHaveProperty('logo_uri');
      expect((await register({ redirect_uris: ['cursor://volver'] })).status).toBe(400);
    });

    it('un programa de este computador puede cambiar de puerto', async () => {
      const { body } = await register({ redirect_uris: ['http://127.0.0.1:3000/cb'] });
      const response = await browser().go(
        authorizeUrl(body.client_id, pkce().challenge, { redirect_uri: 'http://127.0.0.1:51999/cb' }),
      );
      expect(uidOf(response)).toBeTruthy();
    });

    it.each([
      'https://127.0.0.1/ficha.json',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/ficha.json',
      'http://ejemplo.co/ficha.json',
    ])('una ficha en %s no se consulta', async (client_id) => {
      const response = await browser().go(authorizeUrl(client_id, pkce().challenge));
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
    });

    it('una ficha publicada y válida conecta y renueva, sin registrarse', async () => {
      const client_id = 'https://chatgpt.com/oauth/ficha.json';
      const read = jest.spyOn(transport, 'outboundHttpTransport').mockResolvedValue({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id,
          client_name: 'ChatGPT',
          redirect_uris: [CALLBACK],
          token_endpoint_auth_method: 'none',
        }),
        truncated: false,
      });
      const who = browser();
      const { verifier, challenge } = pkce();
      const uid = uidOf(await who.go(authorizeUrl(client_id, challenge)));
      expect((await who.api(uid)).data.program).toMatchObject({ name: 'ChatGPT', known: true });
      const { data } = await who.api(`${uid}/approve`, choice());
      const back = new URL((await who.go(data.return_to)).headers.get('location') as string);
      const code = back.searchParams.get('code') as string;
      const { status, body } = await exchange({ code, verifier, client_id });
      expect(status).toBe(200);
      expect((await ask(body.access_token)).status).toBe(200);
      expect((await refresh(body.refresh_token, client_id)).status).toBe(200);
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', url: client_id }));
      expect(world.rows.mcp_oauth_clients).toHaveLength(0);
    });

    it('registrar sin parar desde una IP se frena', async () => {
      const statuses: number[] = [];
      for (let i = 0; i <= MCP_OAUTH_PER_MINUTE.register; i++) {
        statuses.push((await register()).status);
      }
      expect(statuses.filter((s) => s === 201)).toHaveLength(MCP_OAUTH_PER_MINUTE.register);
      expect(statuses.at(-1)).toBe(429);
    });
  });

  describe('la decisión de la persona', () => {
    it('ver la pantalla no conecta nada; cancelar tampoco', async () => {
      const { who, uid } = await start();
      expect((await who.api(uid)).status).toBe(200);
      const { data } = await who.api(`${uid}/deny`, {});
      const back = new URL((await who.go(data.return_to)).headers.get('location') as string);
      expect(back.searchParams.get('error')).toBe('access_denied');
      expect(back.searchParams.get('code')).toBeNull();
      expect(world.rows.store_api_keys).toHaveLength(0);
    });

    it('un enlace iniciado en otro navegador no se puede aprobar', async () => {
      const { uid } = await start();
      const other = browser();
      expect((await other.api(uid)).status).toBe(410);
      expect((await other.api(`${uid}/approve`, choice())).status).toBe(410);
      expect(world.rows.store_api_keys).toHaveLength(0);
    });

    it.each(['', `${LAURA}:STORE_ECOMMERCE`, `${LAURA}:STORE_DELIVERY`])(
      'la sesión «%s» no conecta nada',
      async (session) => {
        const { who, uid } = await start(browser(session));
        expect((await who.api(uid)).status).toBe(403);
        expect((await who.api(`${uid}/approve`, choice())).status).toBe(403);
        expect(world.rows.store_api_keys).toHaveLength(0);
      },
    );

    it('solo ofrece las tiendas encendidas donde la persona puede conectar', async () => {
      world.rows.store_mcp_settings[1].enabled = false;
      const { who, uid } = await start();
      expect((await who.api(uid)).data.stores).toEqual([
        { id: STORE_A, name: 'Tienda A', changes_enabled: false },
      ]);
      expect((await who.api(`${uid}/approve`, choice({ store_id: STORE_B }))).code).toBe('MCP_DISABLED');
      world.owner.role_permissions.shift();
      expect((await who.api(uid)).data.stores).toEqual([]);
      expect((await who.api(`${uid}/approve`, choice())).status).toBe(403);
      expect((await who.api(`${uid}/approve`, choice({ store_id: 999 }))).status).toBe(403);
      expect(world.rows.store_api_keys).toHaveLength(0);
    });

    it('pide la contraseña, deja corregirla y se responde una sola vez', async () => {
      const { who, uid } = await start();
      expect((await who.api(`${uid}/approve`, choice({ password: 'no' }))).code).toBe('MCP_PASSWORD_INVALID');
      expect((await who.api(`${uid}/approve`, choice({ consent_version: 'vieja' }))).status).toBe(400);
      const two = await Promise.all([
        who.api(`${uid}/approve`, choice()),
        who.api(`${uid}/approve`, choice()),
      ]);
      expect(two.map((r) => r.status).sort()).toEqual([200, 410]);
      expect((await who.api(`${uid}/approve`, choice())).status).toBe(410);
      expect(world.rows.store_api_keys).toHaveLength(1);
    });

    it('volver a conectar el mismo programa vuelve a preguntar', async () => {
      const { who, client_id } = await approve();
      const again = await who.go(authorizeUrl(client_id, pkce().challenge));
      expect(uidOf(again)).toBeTruthy();
    });

    it('lo que nunca se terminó de conectar no gasta el tope de la persona', async () => {
      for (let i = 0; i < 5; i++) await approve();
      expect((await start().then(({ who, uid }) => who.api(`${uid}/approve`, choice()))).code).toBe(
        'MCP_CONNECTION_LIMIT_USER',
      );
      for (const row of world.rows.store_api_keys) row.created_at = new Date(Date.now() - 11 * 60_000);
      const { who, uid } = await start();
      expect((await who.api(`${uid}/approve`, choice())).status).toBe(200);
    });
  });

  describe('el acceso', () => {
    it('solo da lo autorizado y para la tienda elegida', async () => {
      const plain = await connected();
      expect(plain.body).toMatchObject({ token_type: 'Bearer', scope: 'mcp:read', expires_in: 3600 });
      const cashier = await connected({ store_id: STORE_B, personal_data: true });
      expect(cashier.body.scope.split(' ').sort()).toEqual(['mcp:personal_data', 'mcp:read']);
      expect(world.rows.store_api_keys.map((r) => [r.store_id, r.scopes])).toEqual([
        [STORE_A, ['mcp:read']],
        [STORE_B, ['mcp:read', 'mcp:personal_data']],
      ]);
      expect((await ask(plain.access)).status).toBe(200);
    });

    it('sin su comprobante, con otro programa o para otro servicio, el código no sirve', async () => {
      const grant = await approve();
      const other = (await register()).body.client_id;
      expect((await exchange(grant, { code_verifier: 'y'.repeat(43) })).status).toBe(400);
      expect((await exchange(await approve(), { client_id: other })).status).toBe(400);
      expect((await exchange(await approve(), { resource: 'https://otro.co/' })).body.error).toBe('invalid_target');
    });

    it('un código usado dos veces cierra la conexión', async () => {
      const { access, ...grant } = await connected();
      expect((await ask(access)).status).toBe(200);
      expect((await exchange(grant)).body.error).toBe('invalid_grant');
      expect((await ask(access)).status).toBe(401);
      expect(world.rows.store_api_keys[0].revoked_at).toBeInstanceOf(Date);
      expect(closedBy()).toEqual(['reused']);
    });

    it('renueva; repetir una renovación vieja cierra la conexión', async () => {
      const { access, renew, client_id } = await connected();
      const second = await refresh(renew, client_id);
      expect(second.status).toBe(200);
      expect(second.body.refresh_token).not.toBe(renew);
      expect((await ask(second.body.access_token)).status).toBe(200);
      expect((await refresh(renew, client_id)).body.error).toBe('invalid_grant');
      for (const old of [access, second.body.access_token]) expect((await ask(old)).status).toBe(401);
      expect((await refresh(second.body.refresh_token, client_id)).status).toBe(400);
      expect(world.rows.store_api_keys[0].revoked_at).toBeInstanceOf(Date);
      expect(closedBy()).toEqual(['reused']);
    });

    it('desconectar corta el acceso y la renovación en el siguiente intento', async () => {
      const { access, renew, client_id } = await connected();
      expect((await ask(access)).status).toBe(200);
      world.rows.store_api_keys[0].revoked_at = new Date();
      expect((await ask(access)).status).toBe(401);
      expect((await refresh(renew, client_id)).body.error).toBe('invalid_grant');
    });

    it('nada dura más que el plazo elegido', async () => {
      const { access, renew, client_id } = await connected({ expires_in_days: 7 });
      world.rows.store_api_keys[0].expires_at = new Date(Date.now() - 1000);
      expect((await ask(access)).status).toBe(401);
      expect((await refresh(renew, client_id)).body.error).toBe('invalid_grant');
      const latest = Math.max(...world.rows.mcp_oauth_records.map((r) => r.expires_at.getTime()));
      expect(latest).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000 + 1000);
    });

    it('el programa puede desconectarse solo', async () => {
      const { access, renew, client_id } = await connected();
      await net(`${API}/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: renew, client_id }),
      });
      expect((await ask(access)).status).toBe(401);
      expect(world.rows.store_api_keys[0].revoked_at).toBeInstanceOf(Date);
      expect(closedBy()).toEqual(['program']);
    });

    it('perder el permiso o apagar la tienda vale igual que con llave', async () => {
      const { access } = await connected();
      world.rows.store_mcp_settings[0].enabled = false;
      expect((await ask(access)).status).toBe(403);
      world.owner.role_permissions.shift();
      expect((await ask(access)).status).toBe(401);
    });

    it('no viaja en la dirección ni en otro encabezado', async () => {
      const { access } = await connected();
      const headers = { 'content-type': 'application/json', 'x-api-key': access };
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect((await net(RESOURCE, { method: 'POST', headers, body })).status).toBe(401);
      const inUrl = await fetch(`${origin}/api/mcp?t=${access}`, {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${access}` },
        body,
      });
      expect(inUrl.status).toBe(401);
    });
  });

  describe('proponer cambios, con las mismas reglas que con llave', () => {
    const call = async (bearer: string, name: string, args: object) => {
      const client = new Client({ name: 'p', version: '1' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(RESOURCE), {
          requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
          fetch: net as never,
        }),
      );
      const result: any = await client.callTool({ name, arguments: args as Record<string, unknown> });
      await client.close();
      return { text: result.content[0].text as string, isError: !!result.isError };
    };
    const propose = (bearer: string, extra: object = {}) =>
      call(bearer, 'vendix_proponer_cambio', {
        accion: 'update_product_price',
        datos: { product_id: 1, new_price: 13000, ...extra },
      });
    /** La persona, en el panel. */
    const as = <T>(work: () => Promise<T>) =>
      RequestContextService.runIsolated(
        { user_id: LAURA, store_id: STORE_A, organization_id: ORG, permissions: [], is_super_admin: false, is_owner: true } as never,
        work,
      );
    const allow = () => (world.rows.store_mcp_settings[0].changes_enabled = true);

    it('sin marcarlo solo consulta, aunque la tienda lo permita', async () => {
      allow();
      const { access, body } = await connected();
      expect(body.scope).toBe('mcp:read');
      expect((await propose(access)).isError).toBe(true);
      expect(world.rows.mcp_change_requests).toHaveLength(0);
    });

    it('con la tienda apagada no se puede autorizar', async () => {
      const { who, uid } = await start();
      expect((await who.api(`${uid}/approve`, choice({ can_propose: true }))).code).toBe('MCP_CHANGES_DISABLED');
      expect(world.rows.store_api_keys).toHaveLength(0);
    });

    it('marcado, propone; solo la persona aprueba, y queda en su actividad', async () => {
      allow();
      const { access, body } = await connected({ can_propose: true });
      expect(body.scope.split(' ').sort()).toEqual(['mcp:propose', 'mcp:read']);
      expect(world.rows.store_api_keys[0].scopes).toEqual(['mcp:read', 'mcp:propose']);
      expect((await propose(access)).isError).toBe(false);
      expect(applied).not.toHaveBeenCalled();

      const changes = app.get(McpChangesService);
      expect(await as(() => changes.approve(1))).toMatchObject({ status: 'applied', connection_name: 'ChatGPT' });
      expect(applied).toHaveBeenCalledTimes(1);
      const { data } = await as(() => app.get(McpConnectionsService).activityOf(1, 1, 20));
      expect(data).toEqual([expect.objectContaining({ change_status: 'applied' })]);
    });

    it('un acceso pegado en los datos no pasa ni se guarda', async () => {
      allow();
      const { access, renew } = await connected({ can_propose: true });
      for (const secret of [access, renew]) {
        expect((await propose(access, { nota: secret })).isError).toBe(true);
        expect(JSON.stringify(world.rows)).not.toContain(secret);
      }
      expect(world.rows.mcp_change_requests).toHaveLength(0);
    });

    it.each(['la persona', 'el programa'])('si la desconecta %s, lo pendiente ya no se aprueba', async (by) => {
      allow();
      const { access, renew, client_id } = await connected({ can_propose: true });
      await propose(access);
      if (by === 'la persona') await as(() => app.get(McpConnectionsService).revoke(1));
      else {
        await net(`${API}/oauth/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: renew, client_id }),
        });
      }
      expect((await ask(access)).status).toBe(401);
      const { status } = await as(() => app.get(McpChangesService).approve(1));
      expect(status).toBe(by === 'la persona' ? 'disconnected' : 'failed');
      expect(applied).not.toHaveBeenCalled();
    });
  });

  it('la limpieza borra lo vencido y deja lo que está en uso', async () => {
    const { renew, client_id } = await connected();
    await register();
    const store = app.get(McpOauthStore);
    await store.purge(new Date(Date.now() + 8 * 86_400_000));
    expect(world.rows.mcp_oauth_clients.map((r) => r.client_id)).toEqual([client_id]);
    expect(new Set(world.rows.mcp_oauth_records.map((r) => r.kind))).toEqual(new Set(['Grant', 'RefreshToken']));
    expect((await refresh(renew, client_id)).status).toBe(200);
  });
});
