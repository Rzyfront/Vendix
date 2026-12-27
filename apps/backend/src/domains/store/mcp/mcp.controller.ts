import {
  Controller,
  Delete,
  Get,
  Logger,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { DomainConfigService } from '@common/config/domain.config';
import { RequestContextService } from '../../../common/context/request-context.service';
import { Public } from '../../auth/decorators/public.decorator';
import { McpPrincipalService, McpSession } from './auth/mcp-principal.service';
import { McpLimitsService } from './limits/mcp-limits.service';
import { McpToolsService } from './mcp-tools.service';
import { MCP_MAX_BATCH, MCP_MAX_BODY_BYTES } from './mcp.constants';
import { McpHttpError } from './mcp-error';
import { mcpAuthenticateHeader } from './oauth/mcp-oauth.metadata';
import { createMcpEndpoint, McpEndpoint } from './protocol/mcp-sdk.adapter';

const BROWSER_ORIGINS = [
  'https://claude.ai',
  'https://claude.com',
  'https://chatgpt.com',
];

/**
 * Única dirección para programas de IA: `POST /api/mcp`, sin sesiones. El
 * acceso lo decide `McpPrincipalService` con la llave del encabezado; por eso
 * es `@Public()` para la sesión del panel, que aquí no sirve.
 *
 * `@SkipThrottle()`: los programas de IA comparten IP de salida, así que el
 * tope es por llave y por tienda (`McpLimitsService`).
 */
@Controller('mcp')
@Public()
@SkipThrottle()
export class McpController {
  private readonly logger = new Logger(McpController.name);
  private readonly endpoint: McpEndpoint<McpSession>;

  constructor(
    private readonly principals: McpPrincipalService,
    private readonly limits: McpLimitsService,
    tools: McpToolsService,
  ) {
    this.endpoint = createMcpEndpoint(tools, (error) =>
      this.logger.warn(`MCP request rejected: ${error?.name}`),
    );
  }

  @Post()
  async handle(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      assertOrigin(req.headers.origin);
      const session = await this.principals.authenticate(req);
      const body: unknown = req.body;
      const messages = assertBody(req, body);
      await this.takeMinute(session, messages);
      await RequestContextService.runIsolated({ ...session.context }, () =>
        this.endpoint(req, res, body, session),
      );
    } catch (error) {
      this.reject(res, error);
    }
  }

  /** Sin canal abierto ni sesión que cerrar: el protocolo pide 405. */
  @Get()
  get(@Res() res: Response): void {
    methodNotAllowed(res);
  }

  @Delete()
  remove(@Res() res: Response): void {
    methodNotAllowed(res);
  }

  private async takeMinute(session: McpSession, messages: number) {
    let retry: number | null;
    try {
      retry = await this.limits.takeMinute(
        session.api_key_id,
        session.store_id,
        messages,
      );
    } catch {
      throw McpHttpError.of('MCP_UNAVAILABLE');
    }
    if (retry !== null) throw McpHttpError.of('MCP_RATE_LIMITED', retry);
  }

  private reject(res: Response, error: unknown): void {
    if (!(error instanceof McpHttpError)) {
      // Solo el tipo: el mensaje puede citar lo que envió la IA.
      this.logger.error(`MCP request failed: ${(error as Error)?.name}`);
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    const known =
      error instanceof McpHttpError ? error : McpHttpError.of('MCP_UNAVAILABLE');
    if (known.status === 401) {
      res.setHeader(
        'WWW-Authenticate',
        mcpAuthenticateHeader(
          Boolean(res.req?.headers.authorization ?? res.req?.headers['x-api-key']),
        ),
      );
    }
    if (known.retryAfterSeconds) {
      res.setHeader('Retry-After', String(known.retryAfterSeconds));
    }
    sendError(res, known);
  }
}

function sendError(res: Response, error: McpHttpError): void {
  res.status(error.status).json({
    jsonrpc: '2.0',
    id: null,
    error: {
      code: -32000,
      message: error.message,
      ...(error.code ? { data: { error_code: error.code } } : {}),
    },
  });
}

function methodNotAllowed(res: Response): void {
  res.setHeader('Allow', 'POST');
  sendError(res, new McpHttpError(405, null, 'Usa POST.'));
}

/** Sin `Origin` (casi todos los programas) pasa; desde un navegador, solo los conocidos. */
function assertOrigin(origin: string | undefined): void {
  if (!origin) return;
  const base = DomainConfigService.getBaseDomain();
  const extra = (process.env.MCP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if ([...BROWSER_ORIGINS, `https://${base}`, ...extra].includes(origin)) return;
  if (
    process.env.NODE_ENV !== 'production' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  ) {
    return;
  }
  throw McpHttpError.of('MCP_ORIGIN_NOT_ALLOWED');
}

/** Cuántos mensajes trae la petición: cada uno gasta cupo. */
function assertBody(req: Request, body: unknown): number {
  const raw = (req as Request & { rawBody?: { length: number } }).rawBody;
  const size = Math.max(
    Number(req.headers['content-length']) || 0,
    raw?.length ?? 0,
  );
  if (size > MCP_MAX_BODY_BYTES) {
    throw new McpHttpError(413, null, 'La petición es demasiado grande.');
  }
  const messages = Array.isArray(body) ? body.length : 1;
  if (messages < 1 || messages > MCP_MAX_BATCH) {
    throw new McpHttpError(400, null, 'La petición no es válida.');
  }
  return messages;
}
