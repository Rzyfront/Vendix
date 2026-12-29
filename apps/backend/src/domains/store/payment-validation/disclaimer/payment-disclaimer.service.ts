import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { PAYMENT_DISCLAIMER, PAYMENT_DISCLAIMER_TEXT } from './payment-disclaimer';

/**
 * QUI-1464 — aviso de responsabilidad del asistente. La validación automática
 * solo trabaja en tiendas que aceptaron la versión vigente; en las demás el
 * asistente sigue sugiriendo y una persona valida.
 */
@Injectable()
export class PaymentDisclaimerService {
  private readonly logger = new Logger(PaymentDisclaimerService.name);
  /** Tiendas ya avisadas por este proceso: el barrido corre cada minuto. */
  private readonly told = new Set<number>();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /** El texto vigente y si a esta tienda le falta aceptarlo. */
  async get() {
    const storeId = this.storeId();
    const [acceptance, settings] = await Promise.all([
      this.acceptance(storeId),
      this.prisma.payment_assistant_settings.findFirst({
        where: { store_id: storeId },
        select: { enabled: true, mode: true },
      }),
    ]);
    return {
      ...PAYMENT_DISCLAIMER,
      acceptance: acceptance
        ? { accepted_at: acceptance.accepted_at.toISOString(), accepted_by: await this.userName(acceptance.accepted_by_user_id) }
        : null,
      /** Tiene la automática activa sin haber aceptado este texto: está en pausa. */
      pending: !acceptance && !!settings?.enabled && settings.mode === 'auto',
    };
  }

  async isAccepted(): Promise<boolean> {
    return !!(await this.acceptance(this.storeId()));
  }

  /** De esas tiendas, las que aceptaron la versión vigente. Lectura entre tiendas, para el barrido. */
  async acceptedStores(storeIds: number[]): Promise<Set<number>> {
    if (!storeIds.length) return new Set();
    const rows = await this.prisma.withoutScope().payment_disclaimer_acceptances.findMany({
      where: { store_id: { in: storeIds }, version: PAYMENT_DISCLAIMER.version },
      select: { store_id: true },
    });
    return new Set(rows.map((row) => row.store_id));
  }

  /** La persona tiene que haber leído la versión vigente, no una anterior. */
  assertCurrent(version: number | undefined): void {
    if (version !== PAYMENT_DISCLAIMER.version) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_DISCLAIMER_REQUIRED);
    }
  }

  /** Guarda la aceptación dentro de la transacción que activa. Conserva la primera de cada versión. */
  async record(tx: Pick<StorePrismaService, 'payment_disclaimer_acceptances'>, storeId: number): Promise<void> {
    const userId = RequestContextService.getUserId();
    if (!userId) throw new VendixHttpException(ErrorCodes.PAYVAL_DISCLAIMER_REQUIRED);
    await tx.payment_disclaimer_acceptances.createMany({
      data: [{ store_id: storeId, version: PAYMENT_DISCLAIMER.version, text: PAYMENT_DISCLAIMER_TEXT, accepted_by_user_id: userId }],
      skipDuplicates: true,
    });
  }

  /**
   * Aceptar un texto nuevo con la automática ya activa. Lo registrado durante la
   * pausa lo decide una persona: la automática vuelve a contar desde ahora.
   */
  async accept(version: number) {
    const storeId = this.storeId();
    this.assertCurrent(version);
    const accepted = await this.prisma.$transaction(async (tx: any) => {
      // El mismo turno que usa la configuración: activar, apagar y aceptar van en fila.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payment_assistant_settings:${storeId}`}))`;
      if (await this.acceptance(storeId, tx)) return false;
      await this.record(tx, storeId);
      await tx.payment_assistant_settings.updateMany({
        where: { store_id: storeId, mode: 'auto' },
        data: { auto_enabled_at: new Date(), auto_enabled_by_user_id: RequestContextService.getUserId() },
      });
      return true;
    });
    if (accepted) {
      await this.audit.log({
        userId: RequestContextService.getUserId(),
        storeId,
        organizationId: RequestContextService.getOrganizationId(),
        action: 'payment_assistant.disclaimer_accepted',
        resource: 'payment_disclaimer_acceptances',
        newValues: { version },
      });
    }
    return this.get();
  }

  /** Avisa una sola vez por versión que la automática quedó en pausa. Nunca frena el barrido. */
  async notifyPaused(): Promise<void> {
    const storeId = this.storeId();
    if (this.told.has(storeId)) return;
    this.told.add(storeId);
    try {
      const { version } = PAYMENT_DISCLAIMER;
      const sent = await this.prisma.notifications.findFirst({
        where: { store_id: storeId, type: 'payment_auto_validated', data: { path: ['disclaimer_version'], equals: version } },
        select: { id: true },
      });
      if (sent) return;
      await this.notifications.createAndBroadcast(
        storeId,
        'payment_auto_validated',
        'La validación automática de pagos está en pausa',
        'Hay un aviso de responsabilidad nuevo. Léelo y acéptalo en Pagos, en la pestaña del asistente, para que vuelva a validar. Mientras tanto solo sugiere y una persona valida.',
        { route: '/admin/payments/assistant', disclaimer_version: version },
        // Con `rethrow`, un fallo al guardar el aviso también llega al catch y se reintenta.
        { dedupe_key: `payment_disclaimer:${version}`, rethrow: true },
      );
    } catch (error) {
      // Sin avisar todavía: la vuelta siguiente lo intenta otra vez.
      this.told.delete(storeId);
      this.logger.warn(`PAYVAL_DISCLAIMER notification failed store=${storeId}: ${(error as Error)?.message}`);
    }
  }

  private acceptance(storeId: number, db: Pick<StorePrismaService, 'payment_disclaimer_acceptances'> = this.prisma) {
    return db.payment_disclaimer_acceptances.findFirst({
      where: { store_id: storeId, version: PAYMENT_DISCLAIMER.version },
      select: { accepted_at: true, accepted_by_user_id: true },
    });
  }

  private async userName(id: number): Promise<string | null> {
    const [user] = await this.prisma.users.findMany({
      where: { id: { in: [id] } },
      select: { first_name: true, last_name: true },
    });
    return [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || null;
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }
}
