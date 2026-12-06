import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../../common/responses/response.service';
import { ConsolidationService } from '../../../store/accounting/consolidation/consolidation.service';
import { IntercompanyDetectionService } from '../../../store/accounting/consolidation/intercompany-detection.service';
import { ConsolidatedReportsService } from '../../../store/accounting/consolidation/consolidated-reports.service';
import { CreateSessionDto } from '../../../store/accounting/consolidation/dto/create-session.dto';
import { QuerySessionDto } from '../../../store/accounting/consolidation/dto/query-session.dto';
import { QueryTransactionsDto } from '../../../store/accounting/consolidation/dto/query-transactions.dto';
import { CreateAdjustmentDto } from '../../../store/accounting/consolidation/dto/create-adjustment.dto';
import { OrgConsolidationService } from './org-consolidation.service';

/**
 * F9-R6 (plan S11): consolidation from the organization panel, so it no
 * longer depends on `store:*` permissions. Same routes and answers as
 * `store/accounting/consolidation`; it runs in the organization context and,
 * with `?store_id`, under that store once it is proven to belong to the
 * organization (another organization's store → 404). The consolidated
 * reports read the organization's own reports (by establishment and
 * consolidated, F9 T9.2).
 *
 * Permissions: the seed has no `organization:accounting:consolidation:*`
 * (F7a creates them); until then reads use `reports:financial:read` and
 * writes `organization:accounting:journal_entries:create`, both of the seed.
 */
@Controller('organization/accounting/consolidation')
@UseGuards(PermissionsGuard)
export class OrgConsolidationController {
  constructor(
    private readonly org: OrgConsolidationService,
    private readonly consolidation_service: ConsolidationService,
    private readonly intercompany_service: IntercompanyDetectionService,
    private readonly reports_service: ConsolidatedReportsService,
    private readonly response_service: ResponseService,
  ) {}

  // ===== SESSIONS =====

  @Get('sessions')
  @Permissions('reports:financial:read')
  async findAllSessions(
    @Query() query_dto: QuerySessionDto,
    @Query('store_id') store_id?: string,
  ) {
    const result = await this.org.run(store_id, () =>
      this.consolidation_service.findAllSessions(query_dto),
    );
    return this.response_service.success(result);
  }

  @Get('sessions/:id')
  @Permissions('reports:financial:read')
  async findOneSession(
    @Param('id', ParseIntPipe) id: number,
    @Query('store_id') store_id?: string,
  ) {
    const result = await this.org.run(store_id, () =>
      this.consolidation_service.findOneSession(id),
    );
    return this.response_service.success(result);
  }

  @Post('sessions')
  @Permissions('organization:accounting:journal_entries:create')
  async createSession(
    @Body() dto: CreateSessionDto,
    @Query('store_id') store_id?: string,
  ) {
    const result = await this.org.run(store_id, () =>
      this.consolidation_service.createSession(dto),
    );
    return this.response_service.success(result);
  }

  @Patch('sessions/:id/start')
  @Permissions('organization:accounting:journal_entries:create')
  async startSession(@Param('id', ParseIntPipe) id: number) {
    const result = await this.org.run(undefined, () =>
      this.consolidation_service.startSession(id),
    );
    return this.response_service.success(result);
  }

  @Patch('sessions/:id/complete')
  @Permissions('organization:accounting:journal_entries:create')
  async completeSession(@Param('id', ParseIntPipe) id: number) {
    const result = await this.org.run(undefined, () =>
      this.consolidation_service.completeSession(id),
    );
    return this.response_service.success(result);
  }

  @Patch('sessions/:id/cancel')
  @Permissions('organization:accounting:journal_entries:create')
  async cancelSession(@Param('id', ParseIntPipe) id: number) {
    const result = await this.org.run(undefined, () =>
      this.consolidation_service.cancelSession(id),
    );
    return this.response_service.success(result);
  }

  // ===== INTERCOMPANY =====

  @Get('sessions/:id/intercompany')
  @Permissions('reports:financial:read')
  async getDetectedTransactions(
    @Param('id', ParseIntPipe) id: number,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const result = await this.org.run(undefined, () =>
      this.intercompany_service.getDetectedTransactions(id, {
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
      }),
    );
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Post('sessions/:id/detect')
  @Permissions('organization:accounting:journal_entries:create')
  async detectTransactions(
    @Param('id', ParseIntPipe) id: number,
    @Query('store_id') store_id?: string,
  ) {
    const result = await this.org.run(store_id, () =>
      this.intercompany_service.detectTransactions(id),
    );
    return this.response_service.success(result);
  }

  @Patch('sessions/:id/eliminate-all')
  @Permissions('organization:accounting:journal_entries:create')
  async eliminateAll(@Param('id', ParseIntPipe) id: number) {
    const result = await this.org.run(undefined, () =>
      this.intercompany_service.eliminateAll(id),
    );
    return this.response_service.success(result);
  }

  @Patch('intercompany/:txn_id/eliminate')
  @Permissions('organization:accounting:journal_entries:create')
  async eliminateTransaction(@Param('txn_id', ParseIntPipe) txn_id: number) {
    const result = await this.org.run(undefined, () =>
      this.intercompany_service.eliminateTransaction(txn_id),
    );
    return this.response_service.success(result);
  }

  @Post('sessions/:id/auto-eliminate')
  @Permissions('organization:accounting:journal_entries:create')
  async autoEliminateIntercompany(@Param('id', ParseIntPipe) id: number) {
    const result = await this.org.run(undefined, () =>
      this.intercompany_service.autoEliminateIntercompany(id),
    );
    return this.response_service.success(result);
  }

  // ===== DRILL-DOWN / EXPORT =====

  @Get('sessions/:id/transactions')
  @Permissions('reports:financial:read')
  async getTransactionsDrilldown(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: QueryTransactionsDto,
  ) {
    if (query.store_id != null) {
      await this.org.assertStore(query.store_id);
    }
    const result = await this.org.run(undefined, () =>
      this.consolidation_service.getTransactionsDrilldown(id, query),
    );
    return this.response_service.success(result);
  }

  @Get('sessions/:id/export')
  @Permissions('reports:financial:read')
  async exportConsolidation(@Param('id', ParseIntPipe) id: number) {
    const result = await this.org.run(undefined, () =>
      this.consolidation_service.exportConsolidation(id),
    );
    return this.response_service.success(result);
  }

  // ===== ADJUSTMENTS =====

  @Post('sessions/:id/adjustments')
  @Permissions('organization:accounting:journal_entries:create')
  async addManualAdjustment(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateAdjustmentDto,
  ) {
    if (dto.store_id != null) {
      await this.org.assertStore(dto.store_id);
    }
    const result = await this.org.run(undefined, () =>
      this.consolidation_service.addManualAdjustment(id, dto),
    );
    return this.response_service.success(result);
  }

  @Delete('adjustments/:adj_id')
  @Permissions('organization:accounting:journal_entries:create')
  async removeAdjustment(@Param('adj_id', ParseIntPipe) adj_id: number) {
    const result = await this.org.run(undefined, () =>
      this.consolidation_service.removeAdjustment(adj_id),
    );
    return this.response_service.success(result);
  }

  // ===== REPORTS =====

  @Get('sessions/:id/reports/trial-balance')
  @Permissions('reports:financial:read')
  async getConsolidatedTrialBalance(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reports_service.getConsolidatedTrialBalance(
      id,
      this.org.reportSource(),
    );
    return this.response_service.success(result);
  }

  @Get('sessions/:id/reports/balance-sheet')
  @Permissions('reports:financial:read')
  async getConsolidatedBalanceSheet(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reports_service.getConsolidatedBalanceSheet(
      id,
      this.org.reportSource(),
    );
    return this.response_service.success(result);
  }

  @Get('sessions/:id/reports/income-statement')
  @Permissions('reports:financial:read')
  async getConsolidatedIncomeStatement(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reports_service.getConsolidatedIncomeStatement(
      id,
      this.org.reportSource(),
    );
    return this.response_service.success(result);
  }

  @Get('sessions/:id/reports/eliminations')
  @Permissions('reports:financial:read')
  async getEliminationDetail(@Param('id', ParseIntPipe) id: number) {
    const result = await this.org.run(undefined, () =>
      this.reports_service.getEliminationDetail(id),
    );
    return this.response_service.success(result);
  }
}
