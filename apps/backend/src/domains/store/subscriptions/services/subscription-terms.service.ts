import { Injectable, Logger } from '@nestjs/common';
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

export interface TermsAcceptanceRecord {
  id: number;
  terms_version: number;
  /**
   * True when the commit sent neither `terms_accepted` nor `terms_version`
   * and the plan uses the default terms: a client cached before the terms
   * gate shipped. Recorded (version + default text hash) but flagged so it is
   * never confused with an explicit tick.
   */
  implicit: boolean;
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
 *
 * Compatibility (release review P1-3): a commit that carries NEITHER field
 * comes from a client cached before this gate shipped. When the plan uses the
 * default terms it is accepted and recorded as `implicit`. An explicit
 * `terms_accepted: false`, or a plan with its own terms, still requires the
 * explicit acceptance.
 */
@Injectable()
export class SubscriptionTermsService {
  private readonly logger = new Logger(SubscriptionTermsService.name);

  constructor(private readonly prisma: GlobalPrismaService) {}

  async assertAndRecordAcceptance(
    input: TermsAcceptanceInput,
  ): Promise<TermsAcceptanceRecord | null> {
    const plan = await this.prisma.subscription_plans.findUnique({
      where: { id: input.planId },
      select: { id: true, terms_text: true, terms_version: true },
    });
    if (!plan) return null;
    const terms = resolveEffectiveTerms(plan);
    const implicit =
      terms.is_default &&
      input.accepted === undefined &&
      input.version === undefined;

    if (!implicit && input.accepted !== true) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_VALIDATION,
        TERMS_NOT_ACCEPTED_MESSAGE,
      );
    }
    if (!implicit && input.version !== terms.version) {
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
    if (implicit) {
      this.logger.warn(
        `Implicit default-terms acceptance (client without terms fields): acceptance=${row.id} plan=${plan.id} store=${input.storeId}`,
      );
    }
    return { ...row, implicit };
  }
}
