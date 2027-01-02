import { CallHandler, ExecutionContext, Injectable, NestInterceptor, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { catchError, concatMap, from, type Observable } from 'rxjs';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { VEX_CHAT_CONFIRM_MAX_ROWS } from '../contracts/import-decisions';
import { agentCallerOf } from './agent-caller';
import { AgentImportCounterService } from './agent-import-counter.service';
import { AGENT_IMPORT_GUARD_KEY, importHandoffRequired, type AgentImportGuardMeta } from './agent-import.guard';
import { importVexEnabled, rowsMessage } from './import-vex-rules';

/** Body of a `rows` route: a page of a session already validated. */
export interface AgentImportRowsBody {
  session_id?: string;
  offset?: number;
  limit?: number;
  initial_load_ack?: boolean;
  orphan_variant_policy?: string;
}

/** Rows a call is about to write. The module that owns the sessions binds it (`BulkImportRowsSource`). */
export abstract class AgentImportRowsSource {
  abstract requestedRows(body: AgentImportRowsBody): Promise<number>;
}

/**
 * Routes marked `rows`: they write in the same request, so the rows of the
 * conversation are reserved before the handler and left in what was really
 * written when it answers; an error gives them all back (§10.3). Only for
 * assistants: the screen goes through untouched (D4).
 */
@Injectable()
export class AgentImportRowsInterceptor implements NestInterceptor {
  constructor(
    private readonly counter: AgentImportCounterService,
    private readonly reflector: Reflector,
    @Optional() private readonly source?: AgentImportRowsSource,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const request = context.switchToHttp().getRequest<{ headers?: Record<string, string | string[] | undefined>; body?: AgentImportRowsBody }>();
    const caller = agentCallerOf(request);
    // The old loads are held to the rule once the Importer can take what does not fit (O5).
    if (!caller || !importVexEnabled()) return next.handle();
    const body = request.body ?? {};
    const target = this.reflector.get<AgentImportGuardMeta | undefined>(AGENT_IMPORT_GUARD_KEY, context.getHandler())?.context;
    // Before the validation pipe, which turns «"true"» into `true`.
    if (body.initial_load_ack) throw importHandoffRequired({ reason: 'stock', caller, context: target });
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE);
    // Without the session at hand, the most the call may write: a page over the cap is refused, not trimmed.
    const rows = this.source ? await this.source.requestedRows(body) : (body.limit ?? VEX_CHAT_CONFIRM_MAX_ROWS);
    const reserved = await this.counter.reserve(storeId, caller.conversation_id, rows);
    if (reserved.ok === false) {
      throw importHandoffRequired({ reason: 'rows', message: rowsMessage(rows, reserved.used), caller, context: target });
    }
    const { reservation } = reserved;
    return next.handle().pipe(
      concatMap(async (answer: unknown) => {
        await this.counter.settle(reservation, writtenRows(answer));
        return answer;
      }),
      catchError((error: unknown) =>
        from(
          this.counter.settle(reservation, 0).then(() => {
            throw error;
          }),
        ),
      ),
    );
  }
}

/** `successful` of the answer; the replay of a page already counted wrote nothing new. */
function writtenRows(answer: unknown): number {
  const data = (answer as { data?: { successful?: unknown; replayed?: unknown } } | null)?.data;
  if (data?.replayed === true) return 0;
  // An answer that does not say how many keeps the whole reservation.
  return typeof data?.successful === 'number' ? data.successful : Number.MAX_SAFE_INTEGER;
}
