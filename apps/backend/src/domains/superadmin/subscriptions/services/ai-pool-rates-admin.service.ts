import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  AuditAction,
  AuditResource,
  AuditService,
} from '@common/audit/audit.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { AiPoolRatesService } from '../../../store/subscriptions/services/ai-pool-rates.service';
import {
  AI_POOL_DEFAULT_RATES,
  AI_POOL_RATES_SETTINGS_KEY,
  AI_POOL_RATE_FIELDS,
  AiPoolRates,
  parseAiPoolRates,
} from '../../../store/subscriptions/types/ai-pool-rates';
import { UpdateAiPoolRatesDto } from '../dto/update-ai-pool-rates.dto';

export interface AiPoolRatesAdminView {
  rates: AiPoolRates;
  defaults: AiPoolRates;
  updated_at: string | null;
}

/**
 * QUI-1477 — the super admin changes what an image, a minute of voice, a
 * minute of dictation or a classification takes from the AI balance. Only
 * what is spent afterwards uses the new figure.
 */
@Injectable()
export class AiPoolRatesAdminService {
  private readonly logger = new Logger(AiPoolRatesAdminService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly rates: AiPoolRatesService,
    private readonly audit: AuditService,
  ) {}

  async get(): Promise<AiPoolRatesAdminView> {
    const row = await this.prisma.platform_settings.findUnique({
      where: { key: AI_POOL_RATES_SETTINGS_KEY },
    });
    return this.view(parseAiPoolRates(row?.value), row?.updated_at ?? null);
  }

  async update(
    dto: UpdateAiPoolRatesDto,
    userId: number | null,
  ): Promise<AiPoolRatesAdminView> {
    const before = (await this.get()).rates;
    const next: AiPoolRates = { ...before };
    for (const field of AI_POOL_RATE_FIELDS) {
      const value = dto[field];
      if (typeof value === 'number') next[field] = value;
    }
    const changed = AI_POOL_RATE_FIELDS.filter((f) => next[f] !== before[f]);
    if (changed.length === 0) return this.get();

    const now = new Date();
    const value = { ...next } as Prisma.InputJsonObject;
    const saved = await this.prisma.platform_settings.upsert({
      where: { key: AI_POOL_RATES_SETTINGS_KEY },
      create: {
        key: AI_POOL_RATES_SETTINGS_KEY,
        value,
        description: 'Tokens per image, voice, dictation and classification',
      },
      update: { value, updated_at: now },
    });
    this.rates.forget();

    const pick = (source: AiPoolRates) =>
      Object.fromEntries(changed.map((f) => [f, source[f]]));
    try {
      await this.audit.log({
        userId: userId ?? undefined,
        action: AuditAction.UPDATE,
        resource: AuditResource.SETTINGS,
        resourceId: saved.id,
        oldValues: pick(before),
        newValues: pick(next),
        metadata: { key: AI_POOL_RATES_SETTINGS_KEY },
      });
    } catch (error) {
      this.logger.error(
        `Audit write failed for ${AI_POOL_RATES_SETTINGS_KEY}: ${(error as Error).message}`,
      );
    }
    return this.view(next, saved.updated_at);
  }

  private view(rates: AiPoolRates, updatedAt: Date | null): AiPoolRatesAdminView {
    return {
      rates,
      defaults: { ...AI_POOL_DEFAULT_RATES },
      updated_at: updatedAt?.toISOString() ?? null,
    };
  }
}
