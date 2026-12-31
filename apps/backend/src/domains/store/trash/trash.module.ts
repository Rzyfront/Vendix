import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ProductOptionsModule } from '../product-options/product-options.module';
import { TrashProductLeftoversService } from './trash-product-leftovers.service';
import { TrashController } from './trash.controller';
import { TrashService } from './trash.service';

@Module({
  imports: [PrismaModule, ProductOptionsModule, ResponseModule, S3Module],
  controllers: [TrashController],
  providers: [TrashProductLeftoversService, TrashService],
})
export class TrashModule {}
