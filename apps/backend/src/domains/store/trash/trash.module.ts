import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { TrashController } from './trash.controller';
import { TrashService } from './trash.service';

@Module({
  imports: [PrismaModule, ResponseModule],
  controllers: [TrashController],
  providers: [TrashService],
})
export class TrashModule {}
