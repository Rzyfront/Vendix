import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { LoyaltyEvaluatorService } from '../evaluator/loyalty-evaluator.service';
import { ATTEMPTS_TO_REPORT } from '../passes/pass-sync.job';
import { LoyaltySettingsService } from './loyalty-settings.service';

export interface LoyaltyHealth {
  /** Ventas con un pago, devolución o verificación de hace más de 10 minutos sin medir. */
  late_sales: number;
  /** Tarjetas cuyo avance no es la suma de su libro. */
  unbalanced_cards: number;
  /** `null`: Google Wallet está apagado. */
  google: {
    /** Tarjetas guardadas con un cambio por enviar. */
    waiting: number;
    /** De esas, las que ya fallaron varias veces. */
    stuck: number;
    /** De esas, las que Google o la cola frenaron por ir muy rápido. */
    limited: number;
  } | null;
}

/** QUI-1492 — cómo va la tarjeta de fidelidad en todo Vendix. La clave de cada emisor se ve en su lista. */
@Injectable()
export class LoyaltyHealthService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly evaluator: LoyaltyEvaluatorService,
  ) {}

  /** `null`: la función está apagada y no hay nada que revisar. */
  async read(now = new Date()): Promise<LoyaltyHealth | null> {
    const { enabled, google } = await this.settings.platform();
    if (!enabled) return null;
    const [late_sales, unbalanced, passes] = await Promise.all([
      this.evaluator.lateSales(now),
      this.evaluator.unbalanced(),
      google ? this.googlePasses() : null,
    ]);
    return { late_sales, unbalanced_cards: unbalanced.length, google: passes };
  }

  private async googlePasses(): Promise<LoyaltyHealth['google']> {
    const [row] = await this.prisma.$queryRaw<Array<NonNullable<LoyaltyHealth['google']>>>(Prisma.sql`
      SELECT COUNT(*)::int AS waiting,
             (COUNT(*) FILTER (WHERE attempts >= ${ATTEMPTS_TO_REPORT}::int))::int AS stuck,
             (COUNT(*) FILTER (WHERE last_error ~* '429|ratelimit|quota|exhausted|en espera de google'))::int AS limited
        FROM loyalty_passes
       WHERE platform = 'google' AND status <> 'removed' AND synced_version < content_version`);
    return row;
  }
}
