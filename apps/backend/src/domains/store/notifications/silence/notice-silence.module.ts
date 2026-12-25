import { Module } from '@nestjs/common';
import { ResponseModule } from '../../../../common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { NoticeSilenceController } from './notice-silence.controller';
import { NoticeSilenceService } from './notice-silence.service';

/** QUI-1395 · Aparte: lo usan la campana y «Enviar cada cierre», que no se conocen. */
@Module({
  imports: [ResponseModule, PrismaModule],
  controllers: [NoticeSilenceController],
  providers: [NoticeSilenceService],
  exports: [NoticeSilenceService],
})
export class NoticeSilenceModule {}
