import { Module } from '@nestjs/common';
import { S3Module } from '@common/services/s3.module';
import { AccountController } from './account.controller';
import { AccountOrderStreamController } from './account-order-stream.controller';
import { AccountService } from './account.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { NotificationsModule } from '../../store/notifications/notifications.module';

@Module({
  imports: [PrismaModule, S3Module, NotificationsModule],
  controllers: [AccountController, AccountOrderStreamController],
  providers: [AccountService],
  exports: [AccountService],
})
export class AccountModule {}
