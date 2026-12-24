import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { UseGuards } from '@nestjs/common';
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ReconciliationService } from './reconciliation.service';
import { StatementReconciliationService } from './statement-reconciliation.service';
import { ReconciliationMatchingService } from './reconciliation-matching.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { CreateReconciliationDto } from './dto/create-reconciliation.dto';
import { GroupMatchDto } from './dto/group-match.dto';
import { ManualMatchDto } from './dto/manual-match.dto';
import { UpdateStatementBalancesDto } from './dto/update-statement-balances.dto';

@Controller('store/accounting/bank-reconciliation/reconciliations')
@UseGuards(PermissionsGuard)
export class ReconciliationController {
  constructor(
    private readonly reconciliation_service: ReconciliationService,
    private readonly reconciliation_matching_service: ReconciliationMatchingService,
    private readonly response_service: ResponseService,
    private readonly statement_reconciliation: StatementReconciliationService,
  ) {}

  @Get()
  @Permissions('store:accounting:bank_reconciliation:read')
  async findAll(
    @Query('bank_account_id') bank_account_id?: string,
    @Query('status') status?: string,
  ) {
    const result = await this.reconciliation_service.findAll({
      bank_account_id: bank_account_id ? +bank_account_id : undefined,
      status,
    });
    return this.response_service.success(result);
  }

  /** QUI-1330: ¿esta tienda usa la conciliación nueva y contra qué compara? */
  @Get('capabilities')
  @Permissions('store:accounting:bank_reconciliation:read')
  async capabilities() {
    return this.response_service.success(
      await this.statement_reconciliation.capabilities(),
    );
  }

  @Get(':id')
  @Permissions('store:accounting:bank_reconciliation:read')
  async findOne(@Param('id') id: string) {
    const result = await this.reconciliation_service.findOne(+id);
    return this.response_service.success(result);
  }

  @Post()
  @Permissions('store:accounting:bank_reconciliation:create')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() create_dto: CreateReconciliationDto) {
    const result = await this.reconciliation_service.create(create_dto);
    return this.response_service.success(
      result,
      'Reconciliation session created successfully',
    );
  }

  @Patch(':id')
  @Permissions('store:accounting:bank_reconciliation:update')
  async updateBalances(
    @Param('id') id: string,
    @Body() dto: UpdateStatementBalancesDto,
  ) {
    const result = await this.reconciliation_service.updateBalances(+id, dto);
    return this.response_service.success(result, 'Balances updated');
  }

  @Post(':id/auto-match')
  @Permissions('store:accounting:bank_reconciliation:update')
  async autoMatch(@Param('id') id: string) {
    const result = await this.reconciliation_matching_service.autoMatch(+id);
    return this.response_service.success(result, 'Auto-matching completed');
  }

  @Post(':id/manual-match')
  @Permissions('store:accounting:bank_reconciliation:update')
  async manualMatch(@Param('id') id: string, @Body() dto: ManualMatchDto) {
    const result = await this.reconciliation_matching_service.manualMatch(
      +id,
      dto,
    );
    return this.response_service.success(result, 'Manual match created');
  }

  @Post(':id/group-match')
  @Permissions('store:accounting:bank_reconciliation:update')
  async groupMatch(@Param('id') id: string, @Body() dto: GroupMatchDto) {
    const matches = await this.reconciliation_matching_service.groupMatch(
      +id,
      dto,
    );
    return this.response_service.success(
      { matched: matches.length },
      'Group match created',
    );
  }

  @Post(':id/unmatch/:match_id')
  @Permissions('store:accounting:bank_reconciliation:update')
  async unmatch(@Param('id') id: string, @Param('match_id') match_id: string) {
    await this.reconciliation_matching_service.unmatch(+id, +match_id);
    return this.response_service.success(null, 'Match removed successfully');
  }

  @Patch(':id/complete')
  @Permissions('store:accounting:bank_reconciliation:update')
  async complete(@Param('id') id: string) {
    const result = await this.reconciliation_service.complete(+id);
    return this.response_service.success(
      result,
      'Reconciliation completed successfully',
    );
  }

  @Delete(':id')
  @Permissions('store:accounting:bank_reconciliation:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string) {
    await this.reconciliation_service.remove(+id);
    return this.response_service.success(
      null,
      'Reconciliation deleted successfully',
    );
  }
}
