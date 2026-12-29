import {
  Controller,
  Post,
  Body,
  Headers,
  HttpCode,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Public } from '@common/decorators/public.decorator';
import { WebhookHandlerService } from './services/webhook-handler.service';
import { WompiWebhookValidatorService } from './services/wompi-webhook-validator.service';
import { AddiPaymentsService } from './services/addi-payments.service';
import type { AddiNotice } from './processors/addi/addi.types';
import { WebhookEvent } from './interfaces';

@Public()
@ApiTags('Webhooks')
@Controller('store/webhooks')
export class WebhookController {
  private readonly logger = new Logger(WebhookController.name);

  constructor(
    private readonly webhookHandler: WebhookHandlerService,
    private readonly wompiWebhookValidator: WompiWebhookValidatorService,
    private readonly addiPayments: AddiPaymentsService,
  ) {}

  @Post('wompi')
  @ApiOperation({
    summary: 'Handle Wompi webhooks (Nequi, PSE, Cards, Bancolombia)',
  })
  @ApiResponse({ status: 200, description: 'Webhook processed successfully' })
  async handleWompiWebhook(@Body() body: any) {
    try {
      // Validate webhook signature using store-specific credentials
      const { valid, storeId } =
        await this.wompiWebhookValidator.validate(body);

      if (!valid) {
        this.logger.warn(
          `Rejected Wompi webhook — invalid signature (storeId: ${storeId ?? 'unknown'})`,
        );
        // Wompi requires 200 response; returning received: true prevents retries
        return { received: true };
      }

      const event: WebhookEvent = {
        processor: 'wompi',
        eventType: body.event || 'transaction.updated',
        data: body.data,
        rawBody: JSON.stringify(body),
        storeId: storeId ?? undefined,
      };

      await this.webhookHandler.handleWebhook(event);
      return { received: true };
    } catch (error) {
      this.logger.error(`Wompi webhook processing error: ${error.message}`);
      // Always return 200 to Wompi to prevent infinite retries
      return { received: true };
    }
  }

  /**
   * QUI-1406 · Addi takes its notice as delivered only if it gets 200 with the very
   * same body back; otherwise it repeats it every 30 minutes for a day. So a failure
   * here is left as an error on purpose.
   */
  @Post('addi')
  @HttpCode(200)
  @ApiOperation({ summary: 'Handle Addi notices' })
  @ApiResponse({ status: 200, description: 'Same body that was received' })
  async handleAddiNotice(
    @Body() body: Record<string, unknown>,
    @Headers('authorization') authorization: string | undefined,
  ) {
    const result = await this.addiPayments.applyNotice(body as AddiNotice, authorization);
    if (result === 'unauthorized') throw new UnauthorizedException();
    return body;
  }
}
