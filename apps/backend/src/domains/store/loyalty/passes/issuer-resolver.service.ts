import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { isLoyaltyOpen, LoyaltySettingsService } from '../settings/loyalty-settings.service';
import type { WalletPlatform } from './pass-platform';

/** QUI-1492 — con qué emisor se guarda la tarjeta de una tienda en la billetera. */
@Injectable()
export class IssuerResolver {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
  ) {}

  /**
   * El activo de su organización; si no hay, el de Vendix. `null`: no hay botón de
   * billetera y la tarjeta se abre con su enlace.
   */
  async resolve(
    platform: WalletPlatform,
    store_id: number,
  ): Promise<{ id: number; issuer_id: string | null } | null> {
    const [switches, vendix] = await Promise.all([
      this.settings.switches(store_id),
      this.settings.platform(),
    ]);
    if (!isLoyaltyOpen(switches) || !vendix[platform]) return null;
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { organization_id: true },
    });
    if (!store) return null;
    const active = await this.prisma.loyalty_wallet_issuers.findMany({
      where: {
        platform,
        status: 'active',
        OR: [
          { owner: 'organization', organization_id: store.organization_id },
          { owner: 'platform' },
        ],
      },
      select: { id: true, issuer_id: true, owner: true },
    });
    const issuer = active.find(({ owner }) => owner === 'organization') ?? active[0];
    return issuer ? { id: issuer.id, issuer_id: issuer.issuer_id } : null;
  }
}
