import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';

import { ResponseService } from '@common/responses/response.service';

import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RunPayrollTestSetDto } from './dto/run-payroll-test-set.dto';
import { PayrollTestSetService } from './payroll-test-set.service';

/** Payroll test set of a store, with the fiscal permissions of its DIAN panel. */
@Controller('store/invoicing/dian-config/:id/payroll-test-set')
@UseGuards(PermissionsGuard)
export class StorePayrollTestSetController {
  constructor(
    private readonly service: PayrollTestSetService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('invoicing:read')
  async getView(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.getView(id));
  }

  @Post()
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.ACCEPTED)
  async send(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RunPayrollTestSetDto,
  ) {
    await this.service.assertStoreOwned(id);
    return this.response.success(await this.service.requestSend(id, dto));
  }

  @Post('check')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.ACCEPTED)
  async check(@Param('id', ParseIntPipe) id: number) {
    await this.service.assertStoreOwned(id);
    return this.response.success(await this.service.requestCheck(id));
  }

  @Post('confirm')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.OK)
  async confirm(@Param('id', ParseIntPipe) id: number) {
    await this.service.assertStoreOwned(id);
    return this.response.success(
      await this.service.confirmPortalApproval(id),
    );
  }

  @Post('reopen')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.OK)
  async reopen(@Param('id', ParseIntPipe) id: number) {
    await this.service.assertStoreOwned(id);
    return this.response.success(await this.service.reopen(id));
  }
}
