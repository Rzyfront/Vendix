import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { refusedByGateway } from '../../connectors/payment-gateways';
import type {
  PaymentData,
  PaymentResult,
  PaymentStatus,
  RefundResult,
} from '../../interfaces';
import { BasePaymentProcessor } from '../../interfaces/base-processor.interface';
import { PaymentEncryptionService } from '../../services/payment-encryption.service';
import { readAddiAttempt } from '../../utils/addi-attempt.util';
import { addiAccountOf } from './addi-accounts';
import { AddiApiError, AddiClient } from './addi.client';

/** QUI-1406 · Addi as a payment processor: it only gives money back. */
@Injectable()
export class AddiProcessor extends BasePaymentProcessor {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly encryption: PaymentEncryptionService,
  ) {
    super({ enabled: true, testMode: false } as ConstructorParameters<typeof BasePaymentProcessor>[0]);
  }

  /**
   * The customer pays in Addi's page (`AddiPaymentsService`). Any other charge, at
   * the counter included, would register money nobody confirmed.
   */
  async processPayment(_data: PaymentData): Promise<PaymentResult> {
    throw new VendixHttpException(ErrorCodes.PAY_ADDI_ONLINE_ONLY_001);
  }

  async validatePayment(): Promise<boolean> {
    return false;
  }

  /** Addi takes ONE cancellation per purchase, whole or partial. */
  async refundPayment(transactionId: string, amount?: number): Promise<RefundResult> {
    const payment = await this.prisma.payments.findFirst({
      where: { transaction_id: transactionId },
      select: {
        amount: true,
        gateway_response: true,
        store_payment_method: { select: { custom_config: true } },
      },
    });
    const value = amount ?? Number(payment?.amount ?? 0);
    const rejected = (message: string, gatewayResponse?: unknown): RefundResult => ({
      success: false,
      amount: value,
      status: 'failed',
      message,
      ...(gatewayResponse === undefined ? {} : { gatewayResponse }),
    });
    const attempt = readAddiAttempt(payment?.gateway_response);
    if (!payment || !attempt) return rejected('No se encontró esta compra en Addi.');
    const account = addiAccountOf(
      payment.store_payment_method?.custom_config,
      this.encryption,
      attempt.account,
    );
    if (!account?.config.client_secret) {
      return rejected('La tienda ya no tiene las llaves de la cuenta de Addi que recibió este pago.');
    }
    try {
      const answer = await new AddiClient(account.config).cancel(attempt.reference, value);
      return {
        success: true,
        status: 'succeeded',
        amount: value,
        refundId: `addi_refund_${attempt.reference}`,
        gatewayResponse: { provider: 'addi', answer: answer ?? null },
      };
    } catch (error) {
      const body = error instanceof AddiApiError ? (error.body ?? null) : null;
      const statusCode = error instanceof AddiApiError ? (error.statusCode ?? null) : null;
      const gatewayResponse = { provider: 'addi', statusCode, body };
      // 409 does not say whether an earlier request already gave the money back.
      if (refusedByGateway(error) && statusCode !== 409) {
        return rejected(`Addi no aceptó la devolución (respuesta ${statusCode}).`, gatewayResponse);
      }
      return {
        success: false,
        status: 'pending',
        amount: value,
        message:
          'Addi todavía no confirma la devolución. Revísala en el portal de aliados de Addi antes de volver a pedirla.',
        gatewayResponse,
      };
    }
  }

  /** Addi publishes no way of asking for it. */
  async getPaymentStatus(): Promise<PaymentStatus> {
    throw new Error('Addi no permite consultar el estado de un pago.');
  }

  /** Its notices are checked with the credentials of each store (`AddiPaymentsService`). */
  async validateWebhook(): Promise<boolean> {
    return false;
  }
}
