import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AdvertisingSendWindow } from '../advertising-window';
import type { SendResult } from '../interfaces/messaging.interface';

export const LOYALTY_BENEFIT_KINDS = ['double_stamp', 'early_reward', 'coupon'] as const;
export type LoyaltyBenefitKind = (typeof LOYALTY_BENEFIT_KINDS)[number];

/** What a «Tarjeta de fidelidad» campaign gives, besides its message. */
export interface LoyaltyBenefitInput {
  kind: LoyaltyBenefitKind;
  starts_at: Date;
  /** Double stamp only; a coupon ends with the coupon itself. */
  ends_at: Date | null;
  coupon_id: number | null;
}

/** What the rewards of a send may cost the store, in its own currency. */
export interface LoyaltyPrizeCost {
  /** `null`: not enough data to tell (no cost, no price or no sales yet). */
  amount: number | null;
  currency: string;
  /** `price`: the product has no cost, so its price was used. */
  basis: 'cost' | 'price' | 'value';
  /** Coupon only: uses it has left, when they do not reach every recipient. */
  uses_left?: number;
}

/** Who is left out of a commercial contact by the weekly limit of the card. */
export interface LoyaltyOverLimit {
  customers: Set<number>;
  /** The store set 0 contacts a week: everybody is out, whatever they got. */
  notices_off: boolean;
}

export interface LoyaltyCardDelivery {
  campaign_id: number;
  store_id: number;
  account_id: number;
}

export interface LoyaltyCardChannel {
  /** Whether the platform offers the card to the store: off, nothing of it exists. */
  available(store_id: number): Promise<boolean>;
  /** The card customers of the store hold today; `null` without one in force. */
  program(store_id: number, now: Date): Promise<number | null>;
  /** Plain reason why this benefit cannot be given; `null` when it can. */
  problem(store_id: number, benefit: LoyaltyBenefitInput, now: Date): Promise<string | null>;
  /** Card of each customer that can receive the benefit. */
  accounts(
    program_id: number,
    customer_ids: number[],
    kind: LoyaltyBenefitKind,
  ): Promise<Map<number, number>>;
  /** What the rewards may cost if the benefit reaches these cards. */
  prizeCost(store_id: number, benefit: LoyaltyBenefitInput, account_ids: number[], now: Date): Promise<LoyaltyPrizeCost>;
  /** The same for what a campaign already gave; `null` when it gave nothing. */
  givenCost(store_id: number, campaign_id: number, now: Date): Promise<LoyaltyPrizeCost | null>;
  /** Keeps one benefit per campaign; `null` removes the one of a campaign not sent yet. */
  save(
    db: Prisma.TransactionClient,
    campaign: { id: number; store_id: number; user_id: number | null; message: string | null },
    benefit: LoyaltyBenefitInput | null,
  ): Promise<void>;
  /** Customers who already got every commercial contact they may get now. */
  overLimit(store_id: number, customer_ids: number[], channel: string, now: Date): Promise<LoyaltyOverLimit>;
  /** When the notice of a card sounds if it leaves at `at`: hours of the store. */
  soundsAt(store_id: number, at: Date): Promise<AdvertisingSendWindow>;
  /** Gives the benefit to one card and queues its notice. Safe to repeat. */
  deliver(input: LoyaltyCardDelivery): Promise<SendResult>;
}

/**
 * QUI-1492 · Lets the loyalty module plug its card into campaigns and the
 * outbound worker without `messaging/` or `crm/` importing it (it already
 * imports the customers module).
 */
@Injectable()
export class LoyaltyCardChannelRegistry {
  private channel: LoyaltyCardChannel | null = null;

  register(channel: LoyaltyCardChannel): void {
    this.channel = channel;
  }

  get(): LoyaltyCardChannel | null {
    return this.channel;
  }
}

/** Address of a card in `crm_conversations`: never a phone or an email. */
export const loyaltyCardAddress = (account_id: number): string => `loyalty:${account_id}`;

export function loyaltyAccountId(address: string): number | null {
  const match = /^loyalty:(\d+)$/.exec(address);
  return match ? Number(match[1]) : null;
}
