import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ResponseService } from '../../../../common/responses/response.service';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../../common/decorators/industry-module.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { SkipSubscriptionGate } from '../../subscriptions/decorators/skip-subscription-gate.decorator';
import { SpeakKdsPhraseDto } from './kds-voice.dto';
import { KdsVoiceService } from './kds-voice.service';

/** QUI-1272 — voz del tablero de cocina, con el mismo permiso de lectura del KDS. */
@Controller('store/kds/voice')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('restaurant_ops_kds')
export class KdsVoiceController {
  constructor(
    private readonly voice: KdsVoiceService,
    private readonly responseService: ResponseService,
  ) {}

  /**
   * ¿La tienda tiene encendida la voz, y cuál eligió? El tablero lo lee al entrar: quien cocina
   * no siempre puede leer la configuración. Lleva `/status` porque
   * `GET store/kds/voice` lo atendería `GET store/kds/:id`.
   */
  @Get('status')
  @Permissions('store:kds:read')
  async status() {
    const result = await this.voice.status();
    return this.responseService.success(result);
  }

  /**
   * Audio de una frase corta. No escribe datos del negocio. Se exime de la
   * compuerta global de suscripción porque `KdsVoiceService` evalúa la misma
   * suscripción y responde con un aviso del KDS en lugar del modal de planes.
   */
  @Post()
  @Permissions('store:kds:read')
  @SkipSubscriptionGate()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  async speak(@Body() dto: SpeakKdsPhraseDto) {
    const result = await this.voice.speak(dto.text);
    return this.responseService.success(result);
  }
}
