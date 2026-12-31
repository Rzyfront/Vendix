import { Injectable, Logger } from '@nestjs/common';
import { PlatformIncidentService } from '@common/incidents';
import { PlatformOrgService } from '@common/services/platform-org.service';

/** Cuántas tarjetas se nombran en el aviso. */
const NAMED = 20;
const SOURCE = 'loyalty_ledger';

const LATE_KEY = 'loyalty-late-sales';

/** Avisa a Vendix cuando una tarjeta no cuadra con su libro o las ventas se quedan sin medir. */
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
        source: SOURCE,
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

  /** Un solo aviso mientras dure el atraso. Nunca lanza. */
  async late(sales: number): Promise<void> {
    try {
      await this.incidents.report({
        dedupeKey: LATE_KEY,
        source: SOURCE,
        severity: 'warning',
        title: 'Hay ventas sin revisar en la tarjeta de fidelidad',
        summary:
          'Tuvieron un pago, una devolución o una verificación hace más de 10 minutos y sus sellos siguen sin revisar. ' +
          'Las ventas y los pagos siguen igual. ' +
          'Se sigue intentando cada 5 minutos: revisa que el worker y la cola loyalty-evaluate estén corriendo.',
        details: { Ventas: sales },
        tags: ['loyalty'],
        organizationId: (await this.platform_org.getPlatformOrganizationId()) ?? 0,
      });
    } catch (error) {
      this.logger.error(`Atraso sin avisar: ${(error as Error)?.message}`);
    }
  }

  /** Ya no hay ventas atrasadas: se cierra el aviso, y si vuelve a pasar sale otro. */
  caughtUp(): Promise<void> {
    return this.incidents.recover({ source: SOURCE, dedupeKey: LATE_KEY });
  }
}
