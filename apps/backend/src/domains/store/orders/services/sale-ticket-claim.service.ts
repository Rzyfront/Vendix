import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import type { ClaimSaleTicketDto } from '../dto/claim-sale-ticket.dto';

/** Un equipo con la pantalla vieja puede pedir el ticket horas después del cobro. */
const CLAIM_TTL_SECONDS = 24 * 60 * 60;

/**
 * Entrega el ticket automático de un cobro a un solo equipo. Dos equipos pueden ver
 * aprobado el mismo pago (uno lo sigue, otro toca «Verificar pago»): imprime el primero.
 */
@Injectable()
export class SaleTicketClaimService {
  private readonly logger = new Logger(SaleTicketClaimService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async claim(orderId: number, { payments, account_id }: ClaimSaleTicketDto): Promise<{ claimed: boolean }> {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const key = `sale-ticket:${storeId}:${orderId}:${account_id ?? 0}:${payments}`;
    try {
      return { claimed: (await this.redis.set(key, '1', 'EX', CLAIM_TTL_SECONDS, 'NX')) === 'OK' };
    } catch (error) {
      // Mejor un ticket repetido que una venta sin ticket.
      this.logger.warn(`Sale ticket claim failed for order ${orderId}: ${(error as Error).message}`);
      return { claimed: true };
    }
  }
}
