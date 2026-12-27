import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { PaymentEncryptionService } from './payment-encryption.service';
import { WompiClientFactory } from '../processors/wompi/wompi.factory';
import { lastStartWith } from '../connectors/payment-gateways';
import { wompiAccounts } from '../processors/wompi/wompi-accounts';
import { WompiWebhookEvent } from '../processors/wompi/wompi.types';

@Injectable()
export class WompiWebhookValidatorService {
  private readonly logger = new Logger(WompiWebhookValidatorService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly wompiClientFactory: WompiClientFactory,
    private readonly encryptionService: PaymentEncryptionService,
  ) {}

  /**
   * Extract storeId from a Vendix payment reference.
   * Expected format: vendix_{storeId}_{orderId}_{timestamp}
   */
  extractStoreIdFromReference(reference: string): number | null {
    try {
      const parts = reference.split('_');
      if (parts.length < 3 || parts[0] !== 'vendix') return null;
      const storeId = parseInt(parts[1], 10);
      return isNaN(storeId) ? null : storeId;
    } catch {
      return null;
    }
  }

  /**
   * Validate a Wompi webhook event by:
   * 1. Extracting storeId from the transaction reference
   * 2. Looking up the store's Wompi credentials (unscoped)
   * 3. Decrypting the events_secret
   * 4. Verifying the webhook signature using an isolated WompiClient from the factory
   */
  async validate(
    body: any,
  ): Promise<{ valid: boolean; storeId: number | null }> {
    try {
      const reference = body?.data?.transaction?.reference;
      if (!reference) {
        this.logger.warn('Wompi webhook missing transaction reference');
        return { valid: false, storeId: null };
      }

      const storeId = this.extractStoreIdFromReference(reference);
      if (!storeId) {
        this.logger.warn(
          `Could not extract storeId from reference: ${reference}`,
        );
        return { valid: false, storeId: null };
      }

      // Unscoped query — webhooks arrive without tenant context
      const baseClient = this.prisma.withoutScope();
      const storePaymentMethod = await (
        baseClient as any
      ).store_payment_methods.findFirst({
        where: {
          store_id: storeId,
          system_payment_method: { type: 'wompi' },
        },
        // QUI-1405: a payment started before turning the method off, or before
        // disconnecting Wompi, is still confirmed. The signature is what proves
        // the event; `enabled` sorts first in the enum.
        orderBy: { state: 'asc' },
        include: { system_payment_method: true },
      });

      if (!storePaymentMethod?.custom_config) {
        this.logger.warn(`No Wompi config found for store ${storeId}`);
        return { valid: false, storeId };
      }

      const accounts = wompiAccounts(
        storePaymentMethod.custom_config,
        this.encryptionService,
      );
      if (accounts.every(({ config }) => !config.events_secret)) {
        this.logger.warn(
          `No events_secret in Wompi config for store ${storeId}`,
        );
        return { valid: false, storeId };
      }

      const signedBy = accounts.find(
        ({ config, replaced_at }, index) =>
          config.events_secret &&
          this.wompiClientFactory
            .getClient(
              replaced_at ? `store-${storeId}-previous-${index}` : `store-${storeId}`,
              config,
            )
            .validateWebhookSignature(body as WompiWebhookEvent),
      );
      // An account the store no longer uses only speaks for the payments it had.
      const isValid =
        !!signedBy &&
        (!signedBy.replaced_at ||
          (await baseClient.payments.count({
            where: {
              orders: { store_id: storeId },
              created_at: { lte: lastStartWith(signedBy.replaced_at) },
              OR: [{ gateway_reference: reference }, { transaction_id: reference }],
            },
          })) > 0);
      this.logger.log(
        `Webhook signature validation for store ${storeId}: ${isValid ? 'PASSED' : 'FAILED'}`,
      );

      return { valid: isValid, storeId };
    } catch (error) {
      this.logger.error(`Webhook validation error: ${error.message}`);
      return { valid: false, storeId: null };
    }
  }
}
