import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { resolveEffectiveTerms } from '../../../superadmin/subscriptions/utils/plan-terms.util';

/** SHA-256 hex of the exact terms text the buyer accepted. */
export function hashTermsText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface TermsAcceptanceInput {
  planId: number;
  storeId: number;
  organizationId: number | null;
  userId: number | null;
  /** The buyer ticked the terms checkbox. */
  accepted: boolean | undefined;
  /** Version the buyer read; must match the plan's current version. */
  version: number | undefined;
}

export const TERMS_NOT_ACCEPTED_MESSAGE =
  'Debes aceptar los términos y condiciones del plan';
export const TERMS_OUTDATED_MESSAGE =
  'Los términos y condiciones del plan cambiaron. Recarga la página y acéptalos de nuevo';

/**
 * Plan terms acceptance at checkout (PR A planes).
 *
 * Every plan requires the buyer to accept its CURRENT terms: the plan's own
 * text, or DEFAULT_TERMS_TEXT when it has none (decision 3B). The acceptance
 * (who, when, version and hash of the exact text) is appended to
 * subscription_terms_acceptances before any charge or plan change happens.
 * Returns null only when the plan does not exist (the caller 404s on its own).
 */
@Injectable()
export class SubscriptionTermsService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  async assertAndRecordAcceptance(
    input: TermsAcceptanceInput,
  ): Promise<{ id: number; terms_version: number } | null> {
    const plan = await this.prisma.subscription_plans.findUnique({
      where: { id: input.planId },
      select: { id: true, terms_text: true, terms_version: true },
    });
    if (!plan) return null;
    const terms = resolveEffectiveTerms(plan);

    if (input.accepted !== true) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_VALIDATION,
        TERMS_NOT_ACCEPTED_MESSAGE,
      );
    }
    if (input.version !== terms.version) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_VALIDATION,
        TERMS_OUTDATED_MESSAGE,
      );
    }

    const row = await this.prisma.subscription_terms_acceptances.create({
      data: {
        plan_id: plan.id,
        store_id: input.storeId,
        organization_id: input.organizationId,
        user_id: input.userId,
        terms_version: terms.version,
        terms_hash: hashTermsText(terms.text),
      },
      select: { id: true, terms_version: true },
    });
    return row;
  }
}
