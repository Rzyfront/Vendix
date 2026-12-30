import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import { QrService } from '@common/services/qr.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { LOYALTY_PUBLIC_PATH } from '../loyalty.constants';
import type { LoyaltyActor } from './loyalty-actor';
import { isLoyaltyAvailable, LoyaltySettingsService } from './loyalty-settings.service';

/** Los interruptores que maneja la tienda. */
export interface LoyaltyStoreOptions {
  enabled: boolean;
  offer_on_store_qr: boolean;
  offer_after_checkout: boolean;
  offer_own_qr: boolean;
  redeem_requires_card: boolean;
}

/** Los mismos valores con que nace la fila. */
const DEFAULTS: LoyaltyStoreOptions = {
  enabled: false,
  offer_on_store_qr: true,
  offer_after_checkout: true,
  offer_own_qr: true,
  redeem_requires_card: false,
};
const OPTIONS = Object.keys(DEFAULTS) as Array<keyof LoyaltyStoreOptions>;
/** Tamaño para imprimir: 6 cm a 340 puntos por pulgada. */
const QR_PIXELS = 800;

/** Dónde se ofrece la tarjeta y el QR para imprimir. */
@Injectable()
export class LoyaltyStoreSettingsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly audit: AuditService,
    private readonly qr: QrService,
  ) {}

  async read(store_id: number) {
    await this.assertAvailable(store_id);
    const [row, current_url] = await Promise.all([
      this.prisma.store_loyalty_settings.findUnique({ where: { store_id } }),
      this.publicUrl(store_id),
    ]);
    const options = Object.fromEntries(OPTIONS.map((key) => [key, row?.[key] ?? DEFAULTS[key]]));
    const url = row?.qr_url ?? null;
    return {
      ...(options as unknown as LoyaltyStoreOptions),
      own_qr: {
        /** La dirección que lleva el último QR generado. */
        url,
        generated_at: row?.qr_generated_at ?? null,
        /** La de hoy. Vacía: la tienda todavía no tiene dominio. */
        current_url,
        /** El dominio cambió: lo impreso puede llevar a otra parte. */
        outdated: url != null && url !== current_url,
      },
    };
  }

  async update(actor: LoyaltyActor, patch: Partial<LoyaltyStoreOptions>) {
    const before = await this.read(actor.store_id);
    // Solo lo que llegó: un campo ausente no apaga nada.
    const changes = Object.fromEntries(
      OPTIONS.filter((key) => patch[key] != null && patch[key] !== before[key]).map((key) => [key, patch[key]]),
    ) as Partial<LoyaltyStoreOptions>;
    if (!Object.keys(changes).length) return before;
    await this.save(actor, changes);
    await this.audit.log({
      userId: actor.user_id,
      storeId: actor.store_id,
      organizationId: actor.organization_id,
      action: 'LOYALTY_SETTINGS_UPDATED',
      resource: AuditResource.SETTINGS,
      resourceId: actor.store_id,
      oldValues: Object.fromEntries(Object.keys(changes).map((key) => [key, before[key as keyof LoyaltyStoreOptions]])),
      newValues: changes,
    });
    return this.read(actor.store_id);
  }

  /** El QR siempre es negro sobre blanco: con colores de marca algunos celulares no lo leen. */
  async ownQr(actor: LoyaltyActor, now = new Date()): Promise<{ url: string; image: string; generated_at: Date }> {
    await this.assertAvailable(actor.store_id);
    const url = await this.publicUrl(actor.store_id);
    if (!url) {
      throw new VendixHttpException(
        ErrorCodes.ORG_DOMAIN_001,
        'Tu tienda en línea todavía no tiene una dirección. Configúrala para poder generar el QR.',
      );
    }
    const image = await this.qr.generateDataUrl(url, QR_PIXELS);
    await this.save(actor, { qr_url: url, qr_generated_at: now });
    return { url, image, generated_at: now };
  }

  private async publicUrl(store_id: number): Promise<string | null> {
    // Los dominios que crea Vendix nacen sin marcar como principal, y también abren la tienda.
    const domain = await this.prisma.domain_settings.findFirst({
      where: { store_id, domain_type: 'ecommerce', status: 'active' },
      orderBy: [{ is_primary: 'desc' }, { updated_at: 'desc' }],
      select: { hostname: true },
    });
    return domain && new URL(LOYALTY_PUBLIC_PATH, `https://${domain.hostname.replace(/^https?:\/\//, '')}`).href;
  }

  private save(actor: LoyaltyActor, data: Omit<Prisma.store_loyalty_settingsUncheckedUpdateInput, 'store_id'>) {
    const values = { ...data, updated_by: actor.user_id };
    return this.prisma.store_loyalty_settings.upsert({
      where: { store_id: actor.store_id },
      create: { store_id: actor.store_id, ...(values as Partial<LoyaltyStoreOptions>) },
      update: values,
    });
  }

  private async assertAvailable(store_id: number): Promise<void> {
    if (!isLoyaltyAvailable(await this.settings.switches(store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
  }
}
