import type { IncomingMessage, ServerResponse } from 'http';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';

/**
 * Único archivo que conoce la librería oficial del protocolo. Atiende la
 * versión 2026-07-28 y, en la misma dirección y sin guardar sesiones, a los
 * programas de 2025.
 */
export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: 'object'; [key: string]: unknown };
  /** Deja algo guardado en Vendix. Sin esto, solo consulta. */
  writes?: true;
}

export interface McpToolOutput {
  text: string;
  isError?: boolean;
}

export interface McpSurface<TSession> {
  instructions(session: TSession): string;
  /** Ninguna de las dos lanza: lo que lanzaran llegaría tal cual a la IA. */
  listTools(session: TSession): Promise<McpToolDefinition[]>;
  callTool(
    session: TSession,
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpToolOutput>;
}

export type McpEndpoint<TSession> = (
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  session: TSession,
) => Promise<void>;

export function createMcpEndpoint<TSession>(
  surface: McpSurface<TSession>,
  onError: (error: Error) => void,
): McpEndpoint<TSession> {
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const session = authInfo?.extra?.session as TSession;
      const server = new Server(
        { name: 'vendix', title: 'Vendix', version: '1.0.0' },
        { capabilities: { tools: {} }, instructions: surface.instructions(session) },
      );
      server.setRequestHandler('tools/list', async () => ({
        tools: (await surface.listTools(session)).map(({ writes, ...tool }) => ({
          ...tool,
          annotations: {
            title: tool.title,
            readOnlyHint: !writes,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        })),
      }));
      server.setRequestHandler('tools/call', async ({ params }) => {
        const output = await surface.callTool(
          session,
          params.name,
          params.arguments ?? {},
        );
        return {
          content: [{ type: 'text' as const, text: output.text }],
          ...(output.isError ? { isError: true } : {}),
        };
      });
      return server;
    },
    {
      legacy: 'stateless',
      responseMode: 'json',
      maxSubscriptions: 0,
      onerror: onError,
      // Los avisos propios de la librería no dicen nada útil aquí.
      logger: { warn: noop },
    },
  );
  const handle = toNodeHandler(handler);

  return async (req, res, body, session) => {
    // La llave no pasa de aquí: `token` va vacío siempre.
    const authenticated = Object.assign(req, {
      auth: { token: '', clientId: 'vendix', scopes: [], extra: { session } },
    });
    await handle(authenticated, res, body);
  };
}

function noop(): void {
  /* sin registro */
}
