import { Injectable, Logger } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  AI_POOL_DEFAULT_RATES,
  AI_POOL_RATES_SETTINGS_KEY,
  AiPoolRates,
  parseAiPoolRates,
} from '../types/ai-pool-rates';

/** A change of the super admin reaches every process within this time. */
const RATES_MEMO_MS = 30_000;

/**
 * QUI-1477 — equivalences in force of the AI pool. A failed read never stops
 * the AI: the last known values are used, or the defaults.
 */
@Injectable()
export class AiPoolRatesService {
  private readonly logger = new Logger(AiPoolRatesService.name);
  private memo: { rates: AiPoolRates; expires: number } | null = null;

  constructor(private readonly prisma: GlobalPrismaService) {}

  async get(): Promise<AiPoolRates> {
    const now = Date.now();
    if (this.memo && this.memo.expires > now) return this.memo.rates;
    let rates: AiPoolRates;
    try {
      const row = await this.prisma.platform_settings.findUnique({
        where: { key: AI_POOL_RATES_SETTINGS_KEY },
        select: { value: true },
      });
      rates = parseAiPoolRates(row?.value);
    } catch (err) {
      this.logger.warn(`AI pool rates read failed: ${(err as Error).message}`);
      rates = this.memo?.rates ?? { ...AI_POOL_DEFAULT_RATES };
    }
    this.memo = { rates, expires: now + RATES_MEMO_MS };
    return rates;
  }

  /** The process that saved a change applies it at once. */
  forget(): void {
    this.memo = null;
  }
}
