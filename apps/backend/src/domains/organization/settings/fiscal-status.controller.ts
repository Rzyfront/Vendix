import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { RequestContextService } from '@common/context/request-context.service';
import {
  FinalizeFiscalWizardDto,
  MarkFiscalWizardStepDto,
  StartFiscalWizardDto,
} from '@common/dto/fiscal-status.dto';
import { FiscalArea } from '@common/interfaces/fiscal-status.interface';
import { FiscalStatusService } from '@common/services/fiscal-status.service';
import { FiscalEmissionPendingService } from '@common/services/fiscal-emission-pending.service';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';

@ApiTags('Organization Settings — Fiscal Status')
@Controller('organization/settings/fiscal-status')
@UseGuards(PermissionsGuard)
export class FiscalStatusController {
  constructor(
    private readonly fiscalStatus: FiscalStatusService,
    private readonly response: ResponseService,
    private readonly emissionPending: FiscalEmissionPendingService,
  ) {}

  @Get()
  @Permissions('organization:settings:fiscal_status:read')
  @ApiOperation({ summary: 'Read fiscal status for the current organization' })
  async read() {
    const data = await this.fiscalStatus.read(this.requireOrganizationId());
    return this.response.success(data);
  }

  @Get('wizard-prefill')
  @Permissions('organization:settings:fiscal_status:read')
  @ApiOperation({
    summary:
      'Aggregate existing tenant data to prefill the fiscal activation wizard',
  })
  async wizardPrefill(@Query('store_id') storeId?: string) {
    const data = await this.fiscalStatus.buildWizardPrefill({
      organization_id: this.requireOrganizationId(),
      store_id: storeId ? Number(storeId) : null,
    });
    return this.response.success(data);
  }

  @Post(':area/start-wizard')
  @Permissions('organization:settings:fiscal_status:write')
  @ApiOperation({
    summary: 'Start fiscal activation wizard for one or more areas',
  })
  async startWizard(
    @Param('area') area: FiscalArea,
    @Body() body: StartFiscalWizardDto,
  ) {
    const selected_areas = body.selected_areas?.length
      ? body.selected_areas
      : [area];
    const data = await this.fiscalStatus.startWizard({
      organization_id: this.requireOrganizationId(),
      store_id: body.store_id ?? null,
      selected_areas,
      changed_by_user_id: this.requireUserId(),
    });
    return this.response.success(data, 'Fiscal wizard started');
  }

  @Post(':area/mark-step-completed')
  @Permissions('organization:settings:fiscal_status:write')
  @ApiOperation({
    summary: 'Mark a fiscal activation wizard step as completed',
  })
  async markStepCompleted(
    @Param('area') _area: FiscalArea,
    @Body() body: MarkFiscalWizardStepDto,
  ) {
    const data = await this.fiscalStatus.markStepCompleted({
      organization_id: this.requireOrganizationId(),
      store_id: body.store_id ?? null,
      step: body.step,
      ref: body.ref,
      changed_by_user_id: this.requireUserId(),
    });
    // F5-R1: finishing a step changes the pending list.
    await this.emissionPending.invalidate(this.requireOrganizationId());
    return this.response.success(data, 'Fiscal wizard step completed');
  }

  @Post(':area/finalize')
  @Permissions('organization:settings:fiscal_status:write')
  @ApiOperation({ summary: 'Finalize fiscal activation wizard' })
  async finalize(
    @Param('area') area: FiscalArea,
    @Body() body: FinalizeFiscalWizardDto,
  ) {
    const data = await this.fiscalStatus.finalizeActivation({
      organization_id: this.requireOrganizationId(),
      store_id: body.store_id ?? null,
      selected_areas: body.selected_areas?.length
        ? body.selected_areas
        : [area],
      changed_by_user_id: this.requireUserId(),
    });
    // F5-R3 (Q6 = A): the areas are ACTIVE; the response says what is still
    // missing so the assistant can show it and send the merchant to it.
    const pending = await this.emissionPending.afterFinalize(
      { organization_id: this.requireOrganizationId(), store_id: body.store_id ?? null },
      data.areas,
    );
    return this.response.success({ ...data, pending }, 'Fiscal status activated');
  }

  @Post(':area/deactivate')
  @Permissions('organization:settings:fiscal_status:write')
  @ApiOperation({ summary: 'Deactivate a fiscal area if it is not locked' })
  async deactivate(
    @Param('area') area: FiscalArea,
    @Body() body: FinalizeFiscalWizardDto,
  ) {
    const data = await this.fiscalStatus.attemptDeactivation({
      organization_id: this.requireOrganizationId(),
      store_id: body.store_id ?? null,
      area,
      changed_by_user_id: this.requireUserId(),
    });
    return this.response.success(data, 'Fiscal status deactivated');
  }

  @Get(':area/irreversibility-check')
  @Permissions('organization:settings:fiscal_status:read')
  @ApiOperation({ summary: 'Check whether fiscal status is irreversible' })
  async irreversibilityCheck(
    @Param('area') area: FiscalArea,
    @Query('store_id') storeId?: string,
  ) {
    const data = await this.fiscalStatus.checkIrreversibility({
      organization_id: this.requireOrganizationId(),
      store_id: storeId ? Number(storeId) : null,
      area,
    });
    return this.response.success(data);
  }

  private requireOrganizationId(): number {
    const organizationId = RequestContextService.getOrganizationId();
    if (!organizationId) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001);
    }
    return organizationId;
  }

  private requireUserId(): number {
    const userId = RequestContextService.getUserId();
    if (!userId) {
      throw new VendixHttpException(ErrorCodes.SYS_UNAUTHORIZED_001);
    }
    return userId;
  }
}
