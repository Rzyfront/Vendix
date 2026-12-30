import { Injectable, Logger } from '@nestjs/common';
import { PlatformIncidentService } from '@common/incidents';
import { PlatformOrgService } from '@common/services/platform-org.service';

/** Cuántas tarjetas se nombran en el aviso. */
const NAMED = 20;

/** Avisa a Vendix cuando el avance guardado de una tarjeta no es la suma de su libro. */
@Injectable()
export class LoyaltyBalanceAlert {
  private readonly logger = new Logger(LoyaltyBalanceAlert.name);

  constructor(
    private readonly incidents: PlatformIncidentService,
    private readonly platform_org: PlatformOrgService,
  ) {}

  /** Un aviso por negocio y semana. Nunca lanza. */
  async report(organization_id: number, account_ids: readonly number[]): Promise<void> {
    try {
      await this.incidents.report({
        dedupeKey: `loyalty-balance:${organization_id}`,
        source: 'loyalty_ledger',
        severity: 'warning',
        title: 'Tarjetas de fidelidad con un avance que no cuadra',
        summary:
          'El avance guardado de una o más tarjetas no es la suma de sus movimientos. ' +
          'Manda el libro de movimientos: revisa por qué se separaron.',
        details: {
          'Organización (id)': organization_id,
          Tarjetas: account_ids.length,
          'Tarjetas (id)': account_ids.slice(0, NAMED).join(', '),
        },
        tags: ['loyalty'],
        // Va a la organización de Vendix, no a la del negocio.
        organizationId: (await this.platform_org.getPlatformOrganizationId()) ?? 0,
        affected: { organizationId: organization_id },
      });
    } catch (error) {
      this.logger.error(`Descuadre sin avisar: ${(error as Error)?.message}`);
    }
  }
}
