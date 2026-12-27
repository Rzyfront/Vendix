import { Module } from '@nestjs/common';
import { VoucherPaymentProcessor } from './voucher.processor';

@Module({
  providers: [VoucherPaymentProcessor],
  exports: [VoucherPaymentProcessor],
})
export class VoucherPaymentModule {}
