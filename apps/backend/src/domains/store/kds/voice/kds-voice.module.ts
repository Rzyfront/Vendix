import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { SubscriptionsModule } from '../../subscriptions/subscriptions.module';
import { SettingsModule } from '../../settings/settings.module';
import { AIEngineModule } from '../../../../ai-engine/ai-engine.module';
import { VexiSpeechCache } from '../../vexi/vexi-speech.cache';
import { VexiSpeechService } from '../../vexi/vexi-speech.service';
import { KdsVoiceController } from './kds-voice.controller';
import { KdsVoiceService } from './kds-voice.service';

/**
 * QUI-1272 — módulo hoja, aparte de `KdsModule`: `KitchenFireModule` importa
 * `KdsModule`, y sumarle ahí la IA y los ajustes podría cerrar un ciclo.
 *
 * El motor de voz es el mismo de Vexi, pero con su PROPIA instancia de caché:
 * las frases del tablero son casi todas distintas y, compartiéndola, sacarían
 * los audios de «Escuchar», que se volverían a generar y a descontar.
 */
@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    SubscriptionsModule,
    SettingsModule,
    AIEngineModule,
  ],
  controllers: [KdsVoiceController],
  providers: [KdsVoiceService, VexiSpeechService, VexiSpeechCache],
})
export class KdsVoiceModule {}
