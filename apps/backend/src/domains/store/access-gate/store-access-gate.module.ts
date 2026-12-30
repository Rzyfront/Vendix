import { Module } from '@nestjs/common';
import { ResponseModule } from '../../../common/responses/response.module';
import { LoyaltyModule } from '../loyalty/loyalty.module';
import { StoreAccessGateController } from './access-gate.controller';

/** AccessGateService comes from the global `AccessModule`. */
@Module({
  imports: [ResponseModule, LoyaltyModule],
  controllers: [StoreAccessGateController],
})
export class StoreAccessGateModule {}
