import { applyDecorators, SetMetadata, UseGuards, type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { importTargetEnabled, type ImportAgentGuardMark, type ImportTargetKey } from '../contracts/imports-contract';
import { agentCallerOf, type ImportAgentCaller } from './agent-caller';
import { buildImportHandoffUrl, importHandoffFrom } from './import-handoff-url';
import { importHandoffMessage, importVexEnabled, type ImportVexHandoffReason } from './import-vex-rules';

export const AGENT_IMPORT_GUARD_KEY = 'vendix:agent-import-guard';

/** Why an assistant goes through a route that looks like a load. */
export type AgentImportPassReason =
  /** Reads, validates or proposes: the store does not change. */
  | 'reads_only'
  /** Writes, but it does not load records from a file or a list. */
  | 'not_bulk_load';

export type AgentImportGuardMeta = {
  mark: ImportAgentGuardMark;
  reason?: ImportVexHandoffReason;
  /** Module of a route outside `store/imports`: the link opens a new import of it. */
  context?: ImportTargetKey;
} | {
  /** Looked at and let through; the reason is mandatory. */
  mark: 'pass';
  reason: AgentImportPassReason;
  context?: undefined;
};

/** Reason of the marks that never let an agent through; `chat` and `rows` go on to their own rule. */
const CLOSED_MARKS: Partial<Record<ImportAgentGuardMark, ImportVexHandoffReason>> = {
  importer_only: 'importer_action',
  file: 'file',
  ai_rows: 'ai_rows',
  stock: 'stock',
  accounting: 'accounting',
};

/**
 * Why an assistant cannot use the route now, or `null`. What belongs to the
 * importer (`importer_only`) is closed in every phase. The old loads close with
 * O5: until then they are the only way the assistants have to load (D4), and
 * there would be no Importer to send the person to.
 */
export function agentClosedReason(meta: AgentImportGuardMeta | undefined): ImportVexHandoffReason | null {
  if (!meta || meta.mark === 'pass') return null;
  const closed = CLOSED_MARKS[meta.mark];
  if (!closed || (meta.mark !== 'importer_only' && !importVexEnabled())) return null;
  // A file of a module the importer does not load yet: the link says so (§10.3).
  if (meta.mark === 'file' && meta.context && !importTargetEnabled(meta.context)) return 'unsupported';
  return meta.reason ?? closed;
}

/** 409 `IMPORT_VEX_HANDOFF_REQUIRED`: the reason and the link, built here (§10.3). */
export function importHandoffRequired(input: {
  reason: ImportVexHandoffReason;
  message?: string;
  caller: ImportAgentCaller;
  public_id?: string;
  context?: ImportTargetKey;
  attachment_id?: string;
}): VendixHttpException {
  const { reason, caller, public_id, context, attachment_id } = input;
  const from = { from: importHandoffFrom(caller.agent_key), conversation_id: caller.conversation_id };
  return new VendixHttpException(ErrorCodes.IMPORT_VEX_HANDOFF_REQUIRED, input.message ?? importHandoffMessage(reason, context), {
    reason,
    handoff: {
      ...(public_id ? { public_id } : context ? { context } : {}),
      ...(attachment_id ? { attachment_id } : {}),
      url: buildImportHandoffUrl(public_id ? { ...from, public_id } : { ...from, context }),
    },
  });
}

/**
 * Runs before the interceptors, so it never counts the rows of a file: it
 * decides by the mark of the route. Without `X-Vendix-Agent` (the screen) the
 * route answers as always (D4).
 */
@Injectable()
export class AgentImportRouteGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{
      headers?: Record<string, string | string[] | undefined>;
      params?: Record<string, string>;
      body?: { attachment_id?: unknown };
    }>();
    const caller = agentCallerOf(request);
    if (!caller) return true;
    const meta = this.reflector.get<AgentImportGuardMeta | undefined>(AGENT_IMPORT_GUARD_KEY, context.getHandler());
    const reason = agentClosedReason(meta);
    if (!meta || !reason) return true;
    const attachment = request.body?.attachment_id;
    throw importHandoffRequired({
      reason,
      caller,
      public_id: request.params?.public_id,
      context: meta.context,
      ...(typeof attachment === 'string' ? { attachment_id: attachment.slice(0, 40) } : {}),
    });
  }
}

/** Says what an assistant may do with a route that loads data (§10.3, «Marcas de ruta»). */
export function AgentImportGuard(mark: 'pass', options: { reason: AgentImportPassReason }): MethodDecorator;
export function AgentImportGuard(
  mark: ImportAgentGuardMark,
  options?: { reason?: ImportVexHandoffReason; context?: ImportTargetKey },
): MethodDecorator;
export function AgentImportGuard(mark: AgentImportGuardMeta['mark'], options: object = {}): MethodDecorator {
  return applyDecorators(SetMetadata(AGENT_IMPORT_GUARD_KEY, { mark, ...options }), UseGuards(AgentImportRouteGuard));
}
