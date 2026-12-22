import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { canConfirmTablePayments } from '../utils/payment-confirm-permission.util';

interface RequestPermission {
  name?: string;
  status?: string;
}

/**
 * QUI-1351 — cierra los endpoints que confirman un pago pendiente de mesa.
 * No usa `@Permissions` porque su rechazo es genérico: aquí la persona (también
 * la que tiene abierta una versión anterior) lee quién puede confirmar.
 */
@Injectable()
export class PaymentConfirmGuard implements CanActivate {
  private readonly logger = new Logger(PaymentConfirmGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request?.user as
      | { id?: number; roles?: string[]; permissions?: RequestPermission[] }
      | undefined;
    const allowed = canConfirmTablePayments(
      user && {
        roles: user.roles,
        permissions: (user.permissions ?? [])
          .filter((permission) => permission?.status === 'active')
          .map((permission) => permission.name ?? ''),
      },
    );
    if (allowed) return true;
    this.logger.warn(
      `PAYMENT_CONFIRM_DENIED user=${user?.id ?? null} route=${request?.originalUrl ?? null}`,
    );
    throw new VendixHttpException(ErrorCodes.POS_TABLE_PAYMENT_CONFIRM_FORBIDDEN_001);
  }
}
