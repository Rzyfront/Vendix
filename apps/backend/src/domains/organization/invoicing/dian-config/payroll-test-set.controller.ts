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
import { RunPayrollTestSetDto } from '../../../store/payroll/dian-test-set/dto/run-payroll-test-set.dto';
import { OrgDianConfigService } from './dian-config.service';
import { PayrollTestSetService } from '../../../store/payroll/dian-test-set/payroll-test-set.service';

/** Payroll test set of an organization that is the fiscal entity. */
@Controller('organization/invoicing/dian-config/:id/payroll-test-set')
@UseGuards(PermissionsGuard)
export class OrgPayrollTestSetController {
  constructor(
    private readonly service: PayrollTestSetService,
    private readonly org_config: OrgDianConfigService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:invoicing:dian:read')
  async getView(@Param('id', ParseIntPipe) id: number) {
    await this.org_config.assertOrgOwnedConfig(id);
    return this.response.success(await this.service.getView(id));
  }

  @Post()
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.ACCEPTED)
  async send(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RunPayrollTestSetDto,
  ) {
    await this.org_config.assertOrgOwnedConfig(id);
    return this.response.success(await this.service.requestSend(id, dto));
  }

  @Post('check')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.ACCEPTED)
  async check(@Param('id', ParseIntPipe) id: number) {
    await this.org_config.assertOrgOwnedConfig(id);
    return this.response.success(await this.service.requestCheck(id));
  }

  @Post('confirm')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.OK)
  async confirm(@Param('id', ParseIntPipe) id: number) {
    await this.org_config.assertOrgOwnedConfig(id);
    return this.response.success(
      await this.service.confirmPortalApproval(id),
    );
  }

  @Post('reopen')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.OK)
  async reopen(@Param('id', ParseIntPipe) id: number) {
    await this.org_config.assertOrgOwnedConfig(id);
    return this.response.success(await this.service.reopen(id));
  }
}
