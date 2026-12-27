import { applyDecorators, SetMetadata, UseGuards, type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import type { ImportAgentGuardMark, ImportTargetKey } from '../contracts/imports-contract';
import { agentCallerOf, type ImportAgentCaller } from './agent-caller';
import { buildImportHandoffUrl, importHandoffFrom } from './import-handoff-url';
import { importHandoffMessage, type ImportVexHandoffReason } from './import-vex-rules';

export const AGENT_IMPORT_GUARD_KEY = 'vendix:agent-import-guard';

export interface AgentImportGuardMeta {
  mark: ImportAgentGuardMark;
  reason?: ImportVexHandoffReason;
  /** Module of a route outside `store/imports`: the link opens a new import of it. */
  context?: ImportTargetKey;
}

/** Reason of the marks that never let an agent through; `chat` and `rows` go on to their own rule. */
const CLOSED_MARKS: Partial<Record<ImportAgentGuardMark, ImportVexHandoffReason>> = {
  importer_only: 'importer_action',
  file: 'file',
  ai_rows: 'ai_rows',
  stock: 'stock',
  accounting: 'accounting',
};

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
  return new VendixHttpException(ErrorCodes.IMPORT_VEX_HANDOFF_REQUIRED, input.message ?? importHandoffMessage(reason), {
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
 * route answers as always (D4). It holds in every phase: closed by default.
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
    const closed = meta && CLOSED_MARKS[meta.mark];
    if (!meta || !closed) return true;
    const attachment = request.body?.attachment_id;
    throw importHandoffRequired({
      reason: meta.reason ?? closed,
      caller,
      public_id: request.params?.public_id,
      context: meta.context,
      ...(typeof attachment === 'string' ? { attachment_id: attachment.slice(0, 40) } : {}),
    });
  }
}

/** Says what an assistant may do with a route that loads data (§10.3, «Marcas de ruta»). */
export const AgentImportGuard = (
  mark: ImportAgentGuardMark,
  options: Omit<AgentImportGuardMeta, 'mark'> = {},
): MethodDecorator => applyDecorators(SetMetadata(AGENT_IMPORT_GUARD_KEY, { mark, ...options }), UseGuards(AgentImportRouteGuard));
