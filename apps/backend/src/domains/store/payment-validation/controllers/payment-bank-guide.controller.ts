import { Body, Controller, Get, Patch, Query, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { UpdateBankGuideDto } from '../dto/bank-guide.dto';
import { NoticeSourceQueryDto } from '../dto/notice-sources.dto';
import { PaymentBankGuideService } from '../services/payment-bank-guide.service';

/** QUI-1447 — paso a paso «Conectar mi banco» (mismos permisos que configurar el asistente). */
@Controller('store/payment-center/assistant/bank-guide')
@UseGuards(PermissionsGuard)
export class PaymentBankGuideController {
  constructor(
    private readonly guide: PaymentBankGuideService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:payments:view')
  async progress(@Query() { source_id }: NoticeSourceQueryDto) {
    return this.responseService.success(await this.guide.get(source_id), 'Avance de la conexión obtenido');
  }

  @Get('images')
  @Permissions('store:payments:view')
  async images() {
    return this.responseService.success(await this.guide.images(), 'Imágenes del paso a paso obtenidas');
  }

  @Patch()
  @Permissions('store:payments:validate')
  async update(@Body() dto: UpdateBankGuideDto, @Query() { source_id }: NoticeSourceQueryDto) {
    return this.responseService.success(await this.guide.update(dto, source_id), 'Avance de la conexión guardado');
  }
}
