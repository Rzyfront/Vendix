import { randomInt } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { readScanCode } from '../cards/card-codes';
import { isLoyaltyOpen, LoyaltySettingsService } from '../settings/loyalty-settings.service';
import {
  assertRewardUsable,
  isStoreInProgram,
  lockLoyaltyReward,
  type LoyaltyReward,
  type LoyaltyTx,
  readLoyaltyReward,
  resolveRewardProduct,
} from './loyalty-reward-claim.util';
import { REWARD_CODE_PREFIX } from './loyalty-reward.rules';

export interface PreparedLoyaltyReward {
  coupon_code: string;
  /** El producto que debe ir en la venta; `null` si el premio descuenta un valor. */
  product_id: number | null;
  variant_id: number | null;
}

/** Sin letras ni números que se confundan al leerlos. */
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = (): string =>
  REWARD_CODE_PREFIX +
  Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');

/** La vigencia la manda el premio; la del cupón solo tiene que no estorbar. */
const NO_END = new Date('2099-12-31T00:00:00.000Z');

@Injectable()
export class LoyaltyRewardsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
  ) {}

  /**
   * Deja listo el cupón personal del premio en esa sede. Se puede repetir.
   * `card`: el código escaneado, o `true` si quien llama ya comprobó que es del dueño.
   */
  async prepare(reward_id: number, store_id: number, card?: string | true): Promise<PreparedLoyaltyReward> {
    const context = RequestContextService.getContext();
    if (!context?.store_id || context.store_id !== store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (!isLoyaltyOpen(await this.settings.switches(store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
    if (card !== true) await this.assertCardShown(reward_id, store_id, card);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.prisma.$transaction((tx: LoyaltyTx) =>
          this.prepareInTx(tx, reward_id, store_id, context.organization_id),
        );
      } catch (error) {
        // El código ya existía en la tienda: se intenta con otro.
        const repeated =
          error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
        if (!repeated || attempt === 3) throw error;
      }
    }
  }

  /** Si la tienda lo exige, el premio solo sale con la tarjeta de su dueño en la mano. */
  private async assertCardShown(reward_id: number, store_id: number, card_code = ''): Promise<void> {
    const options = await this.prisma.store_loyalty_settings.findUnique({
      where: { store_id },
      select: { redeem_requires_card: true },
    });
    if (!options?.redeem_requires_card) return;
    const scan_code = readScanCode(card_code);
    const card =
      scan_code &&
      (await this.prisma.loyalty_cards.findFirst({
        where: { scan_code, link_status: 'confirmed', account: { rewards: { some: { id: reward_id } } } },
        select: { id: true },
      }));
    if (!card) throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_CARD_REQUIRED);
  }

  private async prepareInTx(
    tx: LoyaltyTx,
    reward_id: number,
    store_id: number,
    organization_id: number | undefined,
  ): Promise<PreparedLoyaltyReward> {
    const found = await readLoyaltyReward(tx, reward_id);
    if (!found || found.organization_id !== organization_id) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_NOT_FOUND);
    }
    if (!(await isStoreInProgram(tx, found.account.program_id, store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_STORE);
    }
    const reward = await lockLoyaltyReward(tx, reward_id);
    assertRewardUsable(reward, { order_id: null, store_id });

    const { discount, product } = await this.discountOf(tx, reward, store_id);
    const existing = await tx.coupons.findFirst({
      where: { store_id, loyalty_reward_id: reward_id },
      select: { id: true, code: true },
    });
    const coupon = existing
      ? await tx.coupons.update({
          where: { id: existing.id },
          data: { ...discount, is_active: true },
          select: { id: true, code: true },
        })
      : await tx.coupons.create({
          data: {
            ...discount,
            store_id,
            loyalty_reward_id: reward_id,
            code: newCode(),
            max_uses: 1,
            // El dueño lo decide el premio, no el cupón.
            max_uses_per_customer: null,
            valid_from: new Date(),
            valid_until: NO_END,
          },
          select: { id: true, code: true },
        });
    await tx.coupon_products.deleteMany({
      where: { coupon_id: coupon.id, ...(product ? { product_id: { not: product.product_id } } : {}) },
    });
    if (product) {
      await tx.coupon_products.createMany({
        data: [{ coupon_id: coupon.id, product_id: product.product_id }],
        skipDuplicates: true,
      });
    }
    return {
      coupon_code: coupon.code,
      product_id: product?.product_id ?? null,
      variant_id: product?.variant_id ?? null,
    };
  }

  /** Cómo descuenta en esta sede, con el precio de hoy. */
  private async discountOf(tx: LoyaltyTx, reward: LoyaltyReward, store_id: number) {
    const whole = { applies_to: 'ALL_PRODUCTS', max_units: null, max_discount_amount: null } as const;
    if (reward.reward_type === 'percent') {
      return {
        product: null,
        discount: {
          ...whole,
          name: `Premio: ${Number(reward.reward_value)} % de descuento`,
          discount_type: 'PERCENTAGE' as const,
          discount_value: reward.reward_value ?? 0,
          max_discount_amount: reward.max_discount,
        },
      };
    }
    const product = await resolveRewardProduct(tx, reward, store_id);
    if (product && !product.is_archived) {
      return {
        product,
        discount: {
          name: `Premio: ${product.name}`.slice(0, 255),
          applies_to: 'SPECIFIC_PRODUCTS' as const,
          discount_type: 'FIXED_AMOUNT' as const,
          discount_value: product.final_price,
          max_units: 1,
          max_discount_amount: null,
        },
      };
    }
    // Esta sede ya no vende el producto: descuenta lo que valía al ganarlo.
    const value = reward.reward_type === 'product' ? reward.fallback_value : reward.reward_value;
    if (!(Number(value) > 0)) throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_PRODUCT_MISSING);
    return {
      product: null,
      discount: {
        ...whole,
        name: 'Premio de la tarjeta de fidelidad',
        discount_type: 'FIXED_AMOUNT' as const,
        discount_value: value!,
      },
    };
  }
}
