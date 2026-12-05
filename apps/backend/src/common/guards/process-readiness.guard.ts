import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ErrorCodes } from '../errors/error-codes';
import { VendixHttpException } from '../errors/vendix-http.exception';
import {
  FiscalProcess,
  FiscalProcessReadinessService,
} from '../services/fiscal-process-readiness.service';

export const PROCESS_READY_KEY = 'fiscal_process_ready';

/**
 * F1 · T1.0 (R5 · DT-38) — la escritura no emisora opera aunque el área
 * fiscal esté INACTIVE, siempre que la configuración alcance para ese proceso.
 * Si falta algo: 422 `FISCAL_PROCESS_NOT_READY` con `details.missing[]`.
 * Requiere `ProcessReadinessGuard` en `@UseGuards` (clase o método).
 */
export const RequireProcessReady = (process: FiscalProcess) =>
  SetMetadata(PROCESS_READY_KEY, process);

@Injectable()
export class ProcessReadinessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly readiness: FiscalProcessReadinessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const process = this.reflector.getAllAndOverride<FiscalProcess>(
      PROCESS_READY_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!process) return true;

    const request = context.switchToHttp().getRequest();
    const organization_id =
      request.organization_id ??
      request.context?.organization_id ??
      request.user?.organization_id;
    // Sin organización no hay entidad fiscal que revisar: el servicio del
    // endpoint responde como hoy.
    if (!organization_id) return true;

    const store_id =
      request.store_id ?? request.context?.store_id ?? request.user?.store_id;
    const rawDate = request.body?.entry_date ?? request.body?.date;
    const date = rawDate ? new Date(rawDate) : null;

    const result = await this.readiness.isProcessReady(process, {
      organization_id: Number(organization_id),
      store_id: store_id != null ? Number(store_id) : null,
      date: date && !isNaN(date.getTime()) ? date : null,
    });
    if (result.ready) return true;

    const list = result.missing.map((m) => m.message).join(' ');
    throw new VendixHttpException(
      ErrorCodes.FISCAL_PROCESS_NOT_READY,
      `Para ${result.action_label} te falta: ${list}`,
      { missing: result.missing },
    );
  }
}
