import { BasePaymentProcessor } from '../../payments/interfaces/base-processor.interface';
import {
  PaymentData,
  PaymentResult,
  RefundResult,
  PaymentStatus,
} from '../../payments/interfaces';
import { WalletBalanceService } from './wallet-balance.service';
import { BadRequestException } from '@nestjs/common';

export class WalletPaymentProcessor extends BasePaymentProcessor {
  private balanceService: WalletBalanceService;

  constructor(balanceService: WalletBalanceService) {
    super({
      enabled: true,
      testMode: false,
      credentials: {},
      settings: {},
    });
    this.balanceService = balanceService;
  }

  async processPayment(paymentData: PaymentData): Promise<PaymentResult> {
    try {
      this.logTransaction('PROCESS_WALLET_PAYMENT', paymentData);

      const walletId = paymentData.metadata?.walletId as number;
      const paymentId = Number(paymentData.metadata?.paymentId);
      if (!walletId || !Number.isInteger(paymentId) || paymentId <= 0 ||
          !paymentData.customerId) {
        return {
          success: false,
          status: 'failed',
          message: 'Wallet, reserved payment and customer are required',
          errorCode: 'WALLET_PRE_DEBIT_REJECTED',
        };
      }

      const result = await this.balanceService.debit(
        walletId,
        paymentData.amount,
        {
          reference_type: 'payment',
          reference_id: paymentId,
          description: `Payment for order #${paymentData.orderId}`,
          created_by: paymentData.customerId,
          expected_store_id: paymentData.storeId,
          expected_customer_id: paymentData.customerId,
        },
      );

      return {
        success: true,
        transactionId: `wallet_${result.transaction.id}`,
        status: 'succeeded',
        message: 'Wallet payment processed successfully',
        gatewayResponse: {
          wallet_transaction_id: result.transaction.id,
          balance_after: result.balance_after,
        },
        nextAction: { type: 'none' },
      };
    } catch (error) {
      if (error instanceof BadRequestException) {
        return { success: false, status: 'failed', message: error.message,
          errorCode: 'WALLET_PRE_DEBIT_REJECTED' };
      }
      return this.handleError(error, 'processPayment');
    }
  }

  /**
   * QUI-1397 — aquí no hay proveedor que devuelva el dinero ni forma de acreditar el
   * saldo: decir «succeeded» dejaba al cliente sin él. Se devuelve desde la orden.
   */
  async refundPayment(_paymentId: string, amount?: number): Promise<RefundResult> {
    return {
      success: false,
      amount: amount || 0,
      status: 'failed',
      message: 'Un pago con billetera se devuelve desde su orden, para que el saldo vuelva al cliente.',
    };
  }

  async validatePayment(paymentData: PaymentData): Promise<boolean> {
    return Boolean(paymentData.amount > 0 && paymentData.metadata?.walletId);
  }

  async getPaymentStatus(transactionId: string): Promise<PaymentStatus> {
    return {
      status: 'succeeded',
      transactionId,
      paidAt: new Date(),
    };
  }

  async validateWebhook(_signature: string, _body: string): Promise<boolean> {
    return true; // Wallet doesn't use external webhooks
  }
}
