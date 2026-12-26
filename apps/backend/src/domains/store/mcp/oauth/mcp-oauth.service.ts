import { INestApplication, Injectable, Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { extractClientIp } from '../../../../common/utils/client-ip.util';
import { outboundHttpTransport } from '../../workflows/webhooks/webhook-transport';
import { McpLimitsService } from '../limits/mcp-limits.service';
import { MCP_OAUTH_MAX_BODY_BYTES } from '../mcp.constants';
import { OAUTH_ROUTES, OauthEngine } from '../protocol/oauth-engine.adapter';
import { McpSettingsService } from '../settings/mcp-settings.service';
import { forceScope, sanitizeOauthClient } from './mcp-oauth-client';
import {
  approvalUrl,
  AUTHORIZATIONS_PATH,
  MCP_OAUTH_SCOPES,
  oauthIssuer,
  RESOURCE_METADATA_PATHS,
  resourceMetadata,
} from './mcp-oauth.metadata';
import { McpOauthStore } from './mcp-oauth.store';

type Step = 'metadata' | 'resource' | 'authorize' | 'token' | 'register' | 'revoke';

const STEPS: Record<string, Step> = {
  [OAUTH_ROUTES.metadata]: 'metadata',
  [OAUTH_ROUTES.authorize]: 'authorize',
  [OAUTH_ROUTES.token]: 'token',
  [OAUTH_ROUTES.register]: 'register',
  [OAUTH_ROUTES.revoke]: 'revoke',
  ...Object.fromEntries(
    RESOURCE_METADATA_PATHS.map((path) => [path, 'resource' as const]),
  ),
};
/** Vuelta de la pantalla de Vendix, con la decisión ya tomada. */
const RESUME = new RegExp(`^${OAUTH_ROUTES.authorize}/[\\w-]{1,64}$`);

const CLIENT_DOCUMENT_BYTES = 5 * 1024;
const CLIENT_DOCUMENT_MS = 2500;

/**
 * Inicio de sesión para programas de IA que no aceptan una llave. Atiende las
 * rutas fijas del estándar en la raíz de la API y nada más; la persona decide
 * en `McpAuthorizationService`.
 */
@Injectable()
export class McpOauthService {
  private readonly logger = new Logger(McpOauthService.name);
  private built?: OauthEngine;

  constructor(
    private readonly store: McpOauthStore,
    private readonly settings: McpSettingsService,
    private readonly limits: McpLimitsService,
  ) {}

  get engine(): OauthEngine {
    return (this.built ??= this.build());
  }

  async handle(req: Request, res: Response, next: NextFunction): Promise<void> {
    const step = STEPS[req.path] ?? (RESUME.test(req.path) ? 'authorize' : null);
    if (!step) {
      next();
      return;
    }
    try {
      await this.attend(step, req, res);
    } catch (error) {
      // Solo el tipo: el mensaje puede citar lo que envió el programa.
      this.logger.error(`MCP sign-in failed: ${(error as Error)?.name}`);
      if (res.headersSent) res.end();
      else this.refuse(step, res, 503, 'temporarily_unavailable');
    }
  }

  private async attend(step: Step, req: Request, res: Response): Promise<void> {
    if (!(await this.settings.platformEnabled())) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (step === 'resource' || step === 'metadata') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (step === 'resource') {
        res.json(resourceMetadata());
        return;
      }
      await this.engine.handle(req, res);
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    // Los datos de la solicitud viajan en la dirección, como pide el estándar;
    // un código o una renovación, nunca.
    if (req.method !== 'OPTIONS') {
      if (req.method !== (step === 'authorize' ? 'GET' : 'POST')) {
        this.refuse(step, res, 405, 'invalid_request');
        return;
      }
      const retry = await this.limits.takeOauth(
        step === 'revoke' ? 'token' : step,
        extractClientIp(req),
      );
      if (retry !== null) {
        res.setHeader('Retry-After', String(retry));
        this.refuse(step, res, 429, 'temporarily_unavailable');
        return;
      }
      if (Number(req.headers['content-length'] ?? 0) > MCP_OAUTH_MAX_BODY_BYTES) {
        this.refuse(step, res, 413, 'invalid_request');
        return;
      }
    }

    if (step === 'authorize' && req.path === OAUTH_ROUTES.authorize) {
      forceScope(req, MCP_OAUTH_SCOPES.join(' '));
    } else if (step === 'token' && req.body && typeof req.body === 'object') {
      // El alcance ya lo decidió la persona.
      delete (req.body as Record<string, unknown>).scope;
    } else if (step === 'register' && req.method === 'POST') {
      req.body = sanitizeOauthClient(req.body);
    }
    await this.engine.handle(req, res);
  }

  private refuse(step: Step, res: Response, status: number, error: string) {
    if (step === 'authorize') res.status(status).type('html').send(errorPage());
    else res.status(status).json({ error });
  }

  private build(): OauthEngine {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error('JWT_SECRET is required');
    return new OauthEngine({
      issuer: oauthIssuer(),
      resource: McpSettingsService.endpoint(),
      scopes: MCP_OAUTH_SCOPES,
      approvalUrl,
      cookiePath: `/api/${AUTHORIZATIONS_PATH}`,
      secret,
      storage: this.store,
      readClientDocument: (url) => this.readClientDocument(url),
      errorPage,
      onError: (error) =>
        this.logger.error(`MCP sign-in failed: ${error?.name}`),
    });
  }

  /**
   * Ficha que un programa publica en su sitio. La dirección la escribe un
   * desconocido: solo `https`, nunca hacia adentro de la red ni con saltos.
   */
  private async readClientDocument(url: string) {
    if (!url.startsWith('https://')) throw new Error('https only');
    const response = await outboundHttpTransport({
      method: 'GET',
      url,
      headers: { accept: 'application/json' },
      timeoutMs: CLIENT_DOCUMENT_MS,
      maxResponseBytes: CLIENT_DOCUMENT_BYTES,
    });
    if (response.status !== 200 || response.truncated) {
      throw new Error('client document not available');
    }
    const document = JSON.parse(response.body) as { client_id?: unknown };
    const cache = response.headers['cache-control'];
    return {
      body: {
        ...sanitizeOauthClient(document),
        client_id: document?.client_id,
      },
      headers: (cache ? { 'cache-control': cache } : {}) as Record<string, string>,
    };
  }
}

/** Se registra después de los lectores de cuerpo y antes de `enableCors`. */
export function mountMcpOauth(app: INestApplication): void {
  const oauth = app.get(McpOauthService, { strict: false });
  app.use((req: Request, res: Response, next: NextFunction) => {
    void oauth.handle(req, res, next);
  });
}

const errorPage = (): string => `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Vendix</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#f8fafc;color:#0f172a}main{max-width:24rem;padding:2rem;text-align:center}h1{font-size:1.25rem}p{color:#475569}</style>
</head><body><main><h1>No se pudo conectar</h1>
<p>La solicitud venció o no es válida. Vuelve al programa e intenta conectar de nuevo.</p>
</main></body></html>`;
