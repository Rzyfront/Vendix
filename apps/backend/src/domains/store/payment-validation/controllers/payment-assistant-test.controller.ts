import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { AssistantTestQueryDto } from '../dto/assistant-test.dto';
import { PaymentAssistantTestService } from '../services/payment-assistant-test.service';

/** QUI-1197 F3 — «Probar» of the payment assistant (same permission as configuring it). */
@Controller('store/payment-center')
@UseGuards(PermissionsGuard)
export class PaymentAssistantTestController {
  constructor(
    private readonly tester: PaymentAssistantTestService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('assistant/test-result')
  @Permissions('store:payments:validate')
  async testResult(@Query() query: AssistantTestQueryDto) {
    return this.responseService.success(await this.tester.result(query.since, query.source_id), 'Resultado de la prueba');
  }
}
