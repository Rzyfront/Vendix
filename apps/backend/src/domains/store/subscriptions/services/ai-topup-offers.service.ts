import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

/** `audit_logs.resource` of every change made to a top-up size. */
export const AI_TOPUP_OFFERS_AUDIT_RESOURCE = 'ai_topup_offers';

/** A size on sale, as the panel and the purchase read it. */
export interface AiTopupOffer {
  code: string;
  name: string;
  tokens: number;
  /** Price in `currency` (COP, whole pesos). */
  price: number;
  currency: string;
  validity_days: number;
  version: number;
}

export interface AiTopupOfferAdminView extends AiTopupOffer {
  id: number;
  is_active: boolean;
  updated_at: Date;
}

/** What the super admin can change. */
export interface AiTopupOfferTerms {
  tokens: number;
  price: number;
  validity_days: number;
  is_active: boolean;
}

export interface AiTopupOfferChange {
  id: number;
  offer_id: number | null;
  changed_by: string | null;
  changed_at: Date | null;
  before: AiTopupOfferTerms | null;
  after: AiTopupOfferTerms | null;
}

type OfferRow = {
  id: number;
  code: string;
  name: string;
  tokens: number;
  price: Prisma.Decimal | number | string;
  currency: string;
  validity_days: number;
  is_active: boolean;
  version: number;
  updated_at: Date;
};

/**
 * QUI-1475 — the AI top-up sizes Vendix sells (`ai_topup_offers`). A change
 * applies to the next purchase only: each `store_ai_topups` row keeps the
 * tokens, price and validity it was sold with.
 */
@Injectable()
export class AiTopupOffersService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  /** Sizes on sale, smallest first. */
  async listOnSale(): Promise<AiTopupOffer[]> {
    const rows = (await this.prisma.ai_topup_offers.findMany({
      where: { is_active: true },
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    })) as OfferRow[];
    return rows.map((row) => this.toOffer(row));
  }

  /**
   * The offer being bought, exactly as the person saw it. Refuses a size that
   * is off, unknown or whose terms changed after the screen loaded.
   */
  async requireOnSale(code: string, version: number): Promise<AiTopupOffer> {
    const row = (await this.prisma.ai_topup_offers.findUnique({
      where: { code },
    })) as OfferRow | null;
    if (!row || !row.is_active) {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_005,
        'Esa recarga ya no está disponible. Escoge otra.',
      );
    }
    if (row.version !== version) {
      throw new VendixHttpException(
        ErrorCodes.AI_TOPUP_006,
        'Esta recarga cambió mientras la mirabas. No se cobró nada: revisa el nuevo valor y vuelve a confirmar.',
      );
    }
    return this.toOffer(row);
  }

  // ------------------------------------------------------------------
  // Super admin
  // ------------------------------------------------------------------

  async listAll(): Promise<AiTopupOfferAdminView[]> {
    const rows = (await this.prisma.ai_topup_offers.findMany({
      orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
    })) as OfferRow[];
    return rows.map((row) => this.toAdminView(row));
  }

  /**
   * Changes a size and records who did it, in one transaction. `version` is
   * the one the admin was editing: two people cannot overwrite each other.
   */
  async update(
    id: number,
    input: AiTopupOfferTerms & { version: number },
    actorUserId: number | null,
    now: Date = new Date(),
  ): Promise<AiTopupOfferAdminView> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const current = (await tx.ai_topup_offers.findUnique({
        where: { id },
      })) as OfferRow | null;
      if (!current) {
        throw new VendixHttpException(
          ErrorCodes.AI_TOPUP_009,
          'No encontramos esa recarga.',
        );
      }
      const before = this.termsOf(current);
      const after: AiTopupOfferTerms = {
        tokens: input.tokens,
        price: input.price,
        validity_days: input.validity_days,
        is_active: input.is_active,
      };
      const unchanged = (Object.keys(after) as Array<keyof AiTopupOfferTerms>).every(
        (key) => before[key] === after[key],
      );
      if (unchanged && current.version === input.version) {
        return this.toAdminView(current);
      }

      const changed = await tx.ai_topup_offers.updateMany({
        where: { id, version: input.version },
        data: {
          ...after,
          price: new Prisma.Decimal(after.price),
          version: { increment: 1 },
          updated_at: now,
        },
      });
      if (changed.count === 0) {
        throw new VendixHttpException(
          ErrorCodes.AI_TOPUP_010,
          'Otra persona cambió esta recarga. Revisa los valores actuales y vuelve a guardar.',
        );
      }
      await tx.audit_logs.create({
        data: {
          user_id: actorUserId,
          action: 'UPDATE',
          resource: AI_TOPUP_OFFERS_AUDIT_RESOURCE,
          resource_id: id,
          old_values: before as unknown as Prisma.InputJsonValue,
          new_values: after as unknown as Prisma.InputJsonValue,
        },
      });
      return this.toAdminView(
        (await tx.ai_topup_offers.findUnique({ where: { id } })) as OfferRow,
      );
    });
  }

  /** Latest changes of every size, newest first. */
  async listChanges(take = 20): Promise<AiTopupOfferChange[]> {
    const rows = await this.prisma.audit_logs.findMany({
      where: { resource: AI_TOPUP_OFFERS_AUDIT_RESOURCE },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take,
      include: { users: { select: { first_name: true, last_name: true } } },
    });
    return rows.map((row) => ({
      id: row.id,
      offer_id: row.resource_id,
      changed_by:
        [row.users?.first_name, row.users?.last_name].filter(Boolean).join(' ') || null,
      changed_at: row.created_at,
      before: row.old_values as unknown as AiTopupOfferTerms | null,
      after: row.new_values as unknown as AiTopupOfferTerms | null,
    }));
  }

  private termsOf(row: OfferRow): AiTopupOfferTerms {
    return {
      tokens: row.tokens,
      price: Number(row.price),
      validity_days: row.validity_days,
      is_active: row.is_active,
    };
  }

  private toOffer(row: OfferRow): AiTopupOffer {
    return {
      code: row.code,
      name: row.name,
      tokens: row.tokens,
      price: Number(row.price),
      currency: row.currency,
      validity_days: row.validity_days,
      version: row.version,
    };
  }

  private toAdminView(row: OfferRow): AiTopupOfferAdminView {
    return {
      ...this.toOffer(row),
      id: row.id,
      is_active: row.is_active,
      updated_at: row.updated_at,
    };
  }
}
