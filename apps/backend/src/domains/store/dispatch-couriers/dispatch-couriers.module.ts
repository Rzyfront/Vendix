import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { DispatchCouriersController } from './dispatch-couriers.controller';
import { DispatchCouriersService } from './dispatch-couriers.service';

@Module({
  imports: [PrismaModule, ResponseModule],
  controllers: [DispatchCouriersController],
  providers: [DispatchCouriersService],
  exports: [DispatchCouriersService],
})
export class DispatchCouriersModule {}
