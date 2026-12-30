import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { PaymentDisclaimerService } from '../disclaimer/payment-disclaimer.service';
import { PaymentAutoValidationService } from './payment-auto-validation.service';

/**
 * QUI-1449 — cada minuto revisa las tiendas que activaron la validación
 * automática. Mirar los pagos pendientes, y no reaccionar a un evento, cubre
 * igual que el aviso llegue antes o después del pago y que la lectura del
 * comprobante termine más tarde. Corre donde corren los demás `@Cron`.
 */
@Injectable()
export class PaymentAutoValidationJob {
  private readonly logger = new Logger(PaymentAutoValidationJob.name);
  private running = false;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly auto: PaymentAutoValidationService,
    private readonly disclaimer: PaymentDisclaimerService,
  ) {}

  @Cron('* * * * *')
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sweep();
    } catch (error) {
      this.logger.error(`PAYVAL_AUTO sweep failed: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  async sweep(): Promise<number> {
    // Lectura entre tiendas deliberada: solo quién activó la opción.
    const raw = this.prisma.withoutScope();
    const active = (await raw.payment_assistant_settings.findMany({
      where: { enabled: true, mode: 'auto', auto_enabled_at: { not: null } },
      select: { store_id: true, store: { select: { organization_id: true } } },
    })) as Array<{ store_id: number; store: { organization_id: number | null } | null }>;
    // Sin aceptar el aviso de responsabilidad vigente, la tienda queda solo con sugerencias (QUI-1464).
    const accepted = await this.disclaimer.acceptedStores(active.map(({ store_id }) => store_id));
    let validated = 0;
    for (const { store_id, store } of active) {
      try {
        validated += await RequestContextService.runIsolated(
          { is_super_admin: false, is_owner: false, store_id, organization_id: store?.organization_id ?? undefined },
          async () => {
            if (accepted.has(store_id)) return this.auto.sweepStore();
            // Sin la automática en el plan no hay nada que aceptar todavía (QUI-1522).
            if (await this.auto.planAllows()) await this.disclaimer.notifyPaused();
            return 0;
          },
        );
      } catch (error) {
        this.logger.error(`PAYVAL_AUTO store=${store_id} failed: ${(error as Error)?.message}`);
      }
    }
    if (validated > 0) this.logger.log(`PAYVAL_AUTO validated=${validated}`);
    return validated;
  }
}
