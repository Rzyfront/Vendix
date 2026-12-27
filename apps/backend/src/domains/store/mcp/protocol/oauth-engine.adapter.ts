import { createHmac, generateKeyPairSync, randomBytes } from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import Provider, { errors, interactionPolicy } from 'oidc-provider';
import type { Adapter, AdapterPayload, KoaContextWithOIDC } from 'oidc-provider';

/**
 * Único archivo que conoce la librería del inicio de sesión (OAuth 2.1 con
 * PKCE). Guarda por medio de `OauthStorage` y no decide permisos: de eso se
 * encarga la conexión.
 */

/** Fila guardada por la librería; `grantId` une todo lo de una conexión. */
export type OauthRecord = Record<string, unknown> & {
  jti?: string;
  grantId?: string;
};

/** `program`: lo pidió el programa. `reused`: repitió un código o una renovación. */
export type GrantCloseReason = 'program' | 'reused';

export interface OauthStorage {
  save(kind: string, id: string, payload: OauthRecord, ttlSeconds: number): Promise<void>;
  find(kind: string, id: string): Promise<OauthRecord | undefined>;
  /** `false` si ya se había usado. Debe ser atómico. */
  consume(kind: string, id: string): Promise<boolean>;
  remove(kind: string, id: string): Promise<void>;
  removeOfGrant(kind: string, grantId: string): Promise<void>;
  closeGrant(grantId: string, by: GrantCloseReason): Promise<void>;
  saveClient(clientId: string, metadata: OauthRecord): Promise<void>;
  findClient(clientId: string): Promise<OauthRecord | undefined>;
}

export interface OauthEngineOptions {
  issuer: string;
  /** Única dirección para la que se emiten accesos. */
  resource: string;
  scopes: readonly string[];
  /** Pantalla de Vendix donde la persona decide. */
  approvalUrl(uid: string): string;
  /** Ruta de la API que lee la cookie de la solicitud. */
  cookiePath: string;
  secret: string;
  storage: OauthStorage;
  /** Ficha publicada por un programa, ya revisada. Lanza si no se puede leer. */
  readClientDocument(url: string): Promise<{ body: unknown; headers: Record<string, string> }>;
  errorPage(code: string): string;
  onError(error: Error): void;
}

export interface PendingRequest {
  uid: string;
  client_id: string;
  client_name?: string;
  redirect_uri: string;
  /** Ya se autorizó o se canceló. */
  decided: boolean;
}

export const OAUTH_ROUTES = {
  authorize: '/oauth/authorize',
  token: '/oauth/token',
  register: '/oauth/register',
  revoke: '/oauth/revoke',
  metadata: '/.well-known/oauth-authorization-server',
} as const;

export const OAUTH_ACCESS_TOKEN_PREFIX = 'vdx_mcpat_';
const OAUTH_REFRESH_TOKEN_PREFIX = 'vdx_mcprt_';
const ACCESS_TOKEN_SHAPE = new RegExp(`^${OAUTH_ACCESS_TOKEN_PREFIX}[\\w-]{43}$`);

export const isOauthAccessToken = (value: unknown): value is string =>
  typeof value === 'string' && ACCESS_TOKEN_SHAPE.test(value);

const ACCESS_TOKEN_SECONDS = 60 * 60;
const REQUEST_SECONDS = 30 * 60;
const CODE_SECONDS = 60;

const epoch = () => Math.floor(Date.now() / 1000);

/**
 * La librería usa `URL.parse`, que es estándar pero llegó en Node 22, y el
 * contenedor de producción corre Node 20. Es lo único que le falta.
 */
const UrlWithParse = URL as unknown as {
  parse?: (url: string, base?: string) => URL | null;
};
UrlWithParse.parse ??= (url, base) => {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
};

export class OauthEngine {
  private readonly provider: Provider;
  private readonly callback: (
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;

  constructor(private readonly options: OauthEngineOptions) {
    this.provider = this.build();
    this.callback = this.provider.callback() as unknown as OauthEngine['callback'];
  }

  handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    return this.callback(this.asIssuer(req), res);
  }

  /** Solicitud que empezó ESTE navegador; `null` si venció o es de otro. */
  async pending(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<PendingRequest | null> {
    try {
      const request = await this.provider.interactionDetails(
        this.asIssuer(req),
        res,
      );
      const client_id = String(request.params.client_id);
      const client = await this.provider.Client.find(client_id);
      if (!client) return null;
      return {
        uid: request.uid,
        client_id,
        client_name: client.clientName,
        redirect_uri: String(request.params.redirect_uri),
        decided: request.result !== undefined,
      };
    } catch (error) {
      if (error instanceof errors.OIDCProviderError) return null;
      throw error;
    }
  }

  static newGrantId(): string {
    return randomBytes(32).toString('base64url');
  }

  /** Entrega el permiso al programa. Devuelve a dónde sigue el navegador. */
  async approve(
    req: IncomingMessage,
    res: ServerResponse,
    approval: {
      grant_id: string;
      client_id: string;
      user_id: number;
      scopes: string[];
      expires_at: Date;
    },
  ): Promise<string> {
    const accountId = String(approval.user_id);
    const grant = new this.provider.Grant({
      accountId,
      clientId: approval.client_id,
      jti: approval.grant_id,
      exp: Math.floor(approval.expires_at.getTime() / 1000),
    } as ConstructorParameters<Provider['Grant']>[0]);
    grant.addResourceScope(this.options.resource, approval.scopes.join(' '));
    await grant.save();
    return this.provider.interactionResult(this.asIssuer(req), res, {
      login: { accountId, remember: false },
      select_account: {},
      consent: { grantId: approval.grant_id },
    });
  }

  deny(req: IncomingMessage, res: ServerResponse): Promise<string> {
    return this.provider.interactionResult(this.asIssuer(req), res, {
      error: 'access_denied',
      error_description: 'The user did not authorize the connection',
    });
  }

  /**
   * La librería arma sus direcciones con lo que dice la petición. Se fija la
   * nuestra: el proxy termina el TLS, y nadie elige con un encabezado a dónde
   * manda Vendix a la persona.
   */
  private asIssuer(req: IncomingMessage): IncomingMessage {
    const { protocol, host } = new URL(this.options.issuer);
    req.headers['x-forwarded-proto'] = protocol.slice(0, -1);
    // No lee el tenant: escribe un valor fijo.
    req.headers['x-forwarded-host'] = host; // host-audit:ignore QUI-1385
    return req;
  }

  private build(): Provider {
    const { options } = this;
    const scope = options.scopes.join(' ');
    const { Check, Prompt } = interactionPolicy;
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

    const provider = new Provider(options.issuer, {
      adapter: (kind: string) => adapterOf(kind, options.storage),
      // La persona decide SIEMPRE, aunque ya haya autorizado antes al programa.
      interactions: {
        policy: [
          new Prompt({ name: 'login', requestable: true }),
          new Prompt({ name: 'select_account', requestable: true }),
          new Prompt(
            { name: 'consent', requestable: true },
            new Check('vendix_approval', 'user approval is required', (ctx) =>
              ctx.oidc.result?.consent?.grantId
                ? Check.NO_NEED_TO_PROMPT
                : Check.REQUEST_PROMPT,
            ),
          ),
        ] as unknown as interactionPolicy.DefaultPolicy,
        url: (_ctx, request) => options.approvalUrl(request.uid),
      },
      loadExistingGrant: (ctx) => {
        const grantId = ctx.oidc.result?.consent?.grantId;
        return Promise.resolve(
          grantId ? ctx.oidc.provider.Grant.find(grantId) : undefined,
        );
      },
      // Quién es la persona y qué puede lo revisa la conexión en cada petición.
      findAccount: (_ctx, sub) => ({
        accountId: sub,
        claims: () => ({ sub }),
      }),
      features: {
        devInteractions: { enabled: false },
        userinfo: { enabled: false },
        rpInitiatedLogout: { enabled: false },
        pushedAuthorizationRequests: { enabled: false },
        dPoP: { enabled: false },
        revocation: { enabled: true },
        registration: { enabled: true, issueRegistrationAccessToken: false },
        clientIdMetadataDocument: { enabled: true, ack: CIMD_ACK },
        resourceIndicators: {
          enabled: true,
          defaultResource: (_ctx, _client, oneOf) => {
            if (typeof oneOf === 'string') return oneOf;
            throw new errors.InvalidTarget('resource parameter is required');
          },
          useGrantedResource: () => true,
          getResourceServerInfo: (_ctx, resource) => {
            if (resource !== options.resource) throw new errors.InvalidTarget();
            return {
              scope,
              audience: options.resource,
              accessTokenFormat: 'opaque',
              accessTokenTTL: ACCESS_TOKEN_SECONDS,
            };
          },
        },
      },
      fetch: async (url) => {
        const { body, headers } = await options.readClientDocument(String(url));
        return new Response(JSON.stringify(body), { status: 200, headers });
      },
      pkce: { required: () => true },
      responseTypes: ['code'],
      clientAuthMethods: ['none'],
      clientDefaults: {
        token_endpoint_auth_method: 'none',
        id_token_signed_response_alg: 'ES256',
      },
      clientBasedCORS: (_ctx, origin, client) =>
        (client.redirectUris ?? []).some((uri) => new URL(uri).origin === origin),
      rotateRefreshToken: true,
      issueRefreshToken: () => true,
      expiresWithSession: () => false,
      ttl: {
        AccessToken: (ctx) => Math.min(ACCESS_TOKEN_SECONDS, untilGrantEnds(ctx)),
        RefreshToken: (ctx) => untilGrantEnds(ctx),
        AuthorizationCode: CODE_SECONDS,
        Interaction: REQUEST_SECONDS,
        Grant: REQUEST_SECONDS,
        Session: CODE_SECONDS,
        IdToken: CODE_SECONDS,
      },
      cookies: {
        names: {
          session: 'vdx_ia_session',
          interaction: 'vdx_ia_request',
          resume: 'vdx_ia_resume',
        },
        keys: [
          createHmac('sha256', options.secret)
            .update('mcp-oauth-cookies')
            .digest('hex'),
        ],
        short: {
          httpOnly: true,
          sameSite: 'lax',
          signed: true,
          path: options.cookiePath,
        },
        long: { httpOnly: true, sameSite: 'lax', signed: true },
      },
      // Nunca se firma nada: los accesos son opacos y no hay `openid`.
      jwks: { keys: [{ ...privateKey.export({ format: 'jwk' }), use: 'sig' }] } as never,
      routes: {
        authorization: OAUTH_ROUTES.authorize,
        token: OAUTH_ROUTES.token,
        registration: OAUTH_ROUTES.register,
        revocation: OAUTH_ROUTES.revoke,
        jwks: '/oauth/jwks',
      },
      renderError: (ctx, out) => {
        ctx.type = 'html';
        ctx.body = options.errorPage(out.error);
      },
    });

    provider.proxy = true;
    prefixTokens(provider.AccessToken, OAUTH_ACCESS_TOKEN_PREFIX);
    prefixTokens(provider.RefreshToken, OAUTH_REFRESH_TOKEN_PREFIX);
    provider.on('server_error', (_ctx, error) => options.onError(error));

    provider.use(async (ctx, next) => {
      await next();
      if (ctx.path === OAUTH_ROUTES.metadata && ctx.status === 200) {
        ctx.body = publicMetadata(ctx.body as Record<string, unknown>, options);
      }
    });
    return provider;
  }
}

/** La librería cambia este valor cuando cambia el borrador: obliga a releerlo. */
const CIMD_ACK = 'draft-03';

function untilGrantEnds(ctx: KoaContextWithOIDC): number {
  const exp = (ctx.oidc.entities.Grant as { exp?: number } | undefined)?.exp;
  return Math.max(1, (exp ?? 0) - epoch());
}

/** Prefijo reconocible, para taparlos en registros y detectar fugas. */
function prefixTokens(model: { prototype: unknown }, prefix: string): void {
  const prototype = model.prototype as { generateTokenId(): string };
  const base = prototype.generateTokenId;
  prototype.generateTokenId = function (this: unknown) {
    return prefix + base.call(this);
  };
}

/** Solo lo que Vendix ofrece; la librería anuncia también lo de OpenID. */
function publicMetadata(
  full: Record<string, unknown>,
  options: OauthEngineOptions,
): Record<string, unknown> {
  const keep = [
    'issuer',
    'authorization_endpoint',
    'token_endpoint',
    'registration_endpoint',
    'revocation_endpoint',
    'code_challenge_methods_supported',
    'token_endpoint_auth_methods_supported',
    'authorization_response_iss_parameter_supported',
    'client_id_metadata_document_supported',
  ];
  return {
    ...Object.fromEntries(keep.map((key) => [key, full[key]])),
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...options.scopes],
  };
}

/** Al pedir un acceso, la librería solo cierra el permiso si algo se repitió. */
const closeReason = (): GrantCloseReason =>
  Provider.ctx?.oidc.route === 'token' ? 'reused' : 'program';

function adapterOf(kind: string, storage: OauthStorage): Adapter {
  const unsupported = () => Promise.resolve(undefined);
  // Sin sesión propia: la única que cuenta es la de Vendix.
  const stored = kind !== 'Session';
  return {
    upsert: (id, payload, expiresIn) => {
      if (!stored) return Promise.resolve();
      return kind === 'Client'
        ? storage.saveClient(id, payload as OauthRecord)
        : storage.save(
            kind,
            id,
            payload as OauthRecord,
            expiresIn ?? REQUEST_SECONDS,
          );
    },
    find: async (id) => {
      if (!stored) return undefined;
      return (await (kind === 'Client'
        ? storage.findClient(id)
        : storage.find(kind, id))) as AdapterPayload | undefined;
    },
    consume: async (id) => {
      if (!(await storage.consume(kind, id))) {
        throw new errors.InvalidGrant('already used');
      }
    },
    destroy: (id) => {
      if (!stored) return Promise.resolve();
      return kind === 'Grant'
        ? storage.closeGrant(id, closeReason())
        : storage.remove(kind, id);
    },
    revokeByGrantId: (grantId) => storage.removeOfGrant(kind, grantId),
    findByUid: unsupported,
    findByUserCode: unsupported,
  };
}
