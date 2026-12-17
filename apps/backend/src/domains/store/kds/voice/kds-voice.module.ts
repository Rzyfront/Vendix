import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { SubscriptionsModule } from '../../subscriptions/subscriptions.module';
import { VexiModule } from '../../vexi/vexi.module';
import { KdsVoiceController } from './kds-voice.controller';
import { KdsVoiceService } from './kds-voice.service';

/**
 * QUI-1272 — módulo hoja, aparte de `KdsModule`: `KitchenFireModule` importa
 * `KdsModule`, y sumarle ahí el árbol de Vexi podría cerrar un ciclo.
 */
@Module({
  imports: [ResponseModule, PrismaModule, SubscriptionsModule, VexiModule],
  controllers: [KdsVoiceController],
  providers: [KdsVoiceService],
})
export class KdsVoiceModule {}
