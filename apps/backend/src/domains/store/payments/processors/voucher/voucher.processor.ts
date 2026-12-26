import { PaymentData, PaymentResult } from '../../interfaces';
import { CashPaymentProcessor } from '../cash/cash.processor';

/**
 * Datáfono (`voucher`): la tarjeta ya pasó por el aparato de la tienda, así que
 * el cobro nace confirmado, igual que en el POS. Vendix no habla con el banco.
 */
export class VoucherPaymentProcessor extends CashPaymentProcessor {
  async processPayment(paymentData: PaymentData): Promise<PaymentResult> {
    this.logTransaction('PROCESS_VOUCHER_PAYMENT', paymentData);
    return {
      success: true,
      transactionId: this.generateTransactionId(),
      status: 'succeeded',
      message: 'Card terminal payment recorded',
    };
  }
}
