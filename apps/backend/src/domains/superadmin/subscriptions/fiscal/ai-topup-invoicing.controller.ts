import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { AiTopupInvoicingService } from './ai-topup-invoicing.service';
import {
  AiTopupInvoiceDecisionDto,
  AiTopupInvoiceListQueryDto,
  AiTopupInvoicePdfQueryDto,
  UpdateAiTopupInvoicingDto,
} from './dto/ai-topup-invoicing.dto';

/** QUI-1502 — the switch, and the top-ups whose invoice needs a person. */
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Permissions('superadmin:subscriptions')
@Controller('superadmin/subscriptions/ai-topups')
export class AiTopupInvoicingAdminController {
  constructor(
    private readonly invoicing: AiTopupInvoicingService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('invoicing')
  async getSwitch() {
    return this.responseService.success(await this.invoicing.getSwitch(), 'AI top-up invoicing');
  }

  @Put('invoicing')
  async updateSwitch(@Body() dto: UpdateAiTopupInvoicingDto) {
    const result = await this.invoicing.updateSwitch(dto, this.userId());
    return this.responseService.updated(result, 'AI top-up invoicing updated');
  }

  @Get('invoices')
  async list(@Query() query: AiTopupInvoiceListQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const { items, total } = await this.invoicing.list(query.view ?? 'undecided', page, limit);
    return this.responseService.paginated(items, total, page, limit, 'AI top-up invoices');
  }

  @Post(':id/invoice/decision')
  async decide(@Param('id', ParseIntPipe) id: number, @Body() dto: AiTopupInvoiceDecisionDto) {
    await this.invoicing.decide(id, dto.decision, this.userId());
    return this.responseService.success(null, 'AI top-up invoice decided');
  }

  @Post(':id/invoice/retry')
  async retry(@Param('id', ParseIntPipe) id: number) {
    await this.invoicing.retry(id, this.userId());
    return this.responseService.success(null, 'AI top-up invoice retried');
  }

  private userId(): number | null {
    return RequestContextService.getContext()?.user_id ?? null;
  }
}

/** QUI-1502 — the store downloads the invoice of its own top-ups. */
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.OWNER, UserRole.SUPER_ADMIN)
@Permissions('subscriptions:read')
@Controller('store/subscriptions/ai-topups')
export class AiTopupInvoiceController {
  constructor(private readonly invoicing: AiTopupInvoicingService) {}

  @Get(':id/invoice/pdf')
  async pdf(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: AiTopupInvoicePdfQueryDto,
    @Res() res: Response,
  ) {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const { buffer, filename } = await this.invoicing.pdfForStore(
      storeId,
      id,
      query.document ?? 'invoice',
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length.toString());
    res.send(buffer);
  }
}
