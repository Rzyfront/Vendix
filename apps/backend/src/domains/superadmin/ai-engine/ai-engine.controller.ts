import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  ParseIntPipe,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { AIEngineConfigService } from './ai-engine.service';
import { AILoggingService } from '../../../ai-engine/ai-logging.service';
import { SearchIndexReconcilerService } from '../../../ai-engine/embeddings/search-index-reconciler.service';
import { AiProviderHealthService } from '../../../ai-engine/provider-health/ai-provider-health.service';
import { ResponseService } from '../../../common/responses/response.service';
import { CreateAIConfigDto, UpdateAIConfigDto, AIConfigQueryDto } from './dto';
import { AIAppHealthQueryDto } from './dto/ai-app-health-query.dto';
import { AICostReportQueryDto } from './dto/ai-cost-report-query.dto';
import { ReconcileSearchIndexDto } from './dto/reconcile-search-index.dto';
import { AICostReportService } from './ai-cost-report.service';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../auth/enums/user-role.enum';

@ApiTags('Admin AI Engine')
@Controller('superadmin/ai-engine')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class AIEngineController {
  constructor(
    private readonly aiEngineConfigService: AIEngineConfigService,
    private readonly aiLoggingService: AILoggingService,
    private readonly responseService: ResponseService,
    private readonly costReportService: AICostReportService,
    private readonly providerHealth: AiProviderHealthService,
    private readonly searchIndex: SearchIndexReconcilerService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create a new AI engine configuration' })
  @ApiResponse({ status: 201, description: 'Configuration created' })
  async create(@Body() dto: CreateAIConfigDto) {
    const result = await this.aiEngineConfigService.create(dto);
    return this.responseService.created(
      result,
      'AI configuration created successfully',
    );
  }

  @Get()
  @ApiOperation({ summary: 'List all AI engine configurations' })
  @ApiResponse({ status: 200, description: 'Configurations retrieved' })
  async findAll(@Query() query: AIConfigQueryDto) {
    const result = await this.aiEngineConfigService.findAll(query);
    return this.responseService.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
      'AI configurations retrieved successfully',
    );
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Get AI engine dashboard statistics' })
  @ApiResponse({ status: 200, description: 'Dashboard stats retrieved' })
  async getDashboardStats() {
    const stats = await this.aiEngineConfigService.getDashboardStats();
    return this.responseService.success(
      stats,
      'Dashboard statistics retrieved successfully',
    );
  }

  @Get('usage-stats')
  @ApiOperation({ summary: 'Get AI usage statistics' })
  @ApiResponse({ status: 200, description: 'Usage statistics retrieved' })
  async getUsageStats(
    @Query('app_key') appKey?: string,
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
    @Query('organization_id') orgId?: string,
    @Query('store_id') storeId?: string,
  ) {
    const filter: any = {};
    if (appKey) filter.app_key = appKey;
    if (orgId) filter.organization_id = Number(orgId);
    if (storeId) filter.store_id = Number(storeId);
    if (dateFrom) filter.date_from = new Date(dateFrom);
    if (dateTo) filter.date_to = new Date(dateTo);

    const stats = await this.aiLoggingService.getUsageStats(filter);
    return this.responseService.success(stats, 'AI usage statistics retrieved');
  }

  @Get('usage-stats/:orgId')
  @ApiOperation({ summary: 'Get AI usage statistics for a specific tenant' })
  @ApiResponse({
    status: 200,
    description: 'Tenant usage statistics retrieved',
  })
  async getUsageByTenant(
    @Param('orgId') orgId: string,
    @Query('date_from') dateFrom?: string,
    @Query('date_to') dateTo?: string,
  ) {
    const stats = await this.aiLoggingService.getUsageByTenant(
      Number(orgId),
      dateFrom ? new Date(dateFrom) : undefined,
      dateTo ? new Date(dateTo) : undefined,
    );
    return this.responseService.success(
      stats,
      'Tenant AI usage statistics retrieved',
    );
  }

  /**
   * Read-only health board per `app_key` (ia-cargas F6): calls, % error,
   * % cut (`finish_reason = 'length'`), % rejected by validation and average
   * tokens. One aggregate query over ai_engine_logs; default last 7 days.
   */
  @Get('app-health')
  @ApiOperation({
    summary: 'AI health per application (error/truncation/validation rates)',
  })
  @ApiResponse({ status: 200, description: 'AI app health retrieved' })
  async getAppHealth(@Query() query: AIAppHealthQueryDto) {
    const report = await this.aiLoggingService.getAppHealth({
      date_from: query.date_from ? new Date(query.date_from) : undefined,
      date_to: query.date_to ? new Date(query.date_to) : undefined,
      app_key: query.app_key,
    });
    return this.responseService.success(report, 'AI app health retrieved');
  }

  /**
   * QUI-1478: connection with each AI provider (accepted, expiry, balance),
   * the indexing queue and the last comparison of the smart search.
   */
  @Get('provider-health')
  @ApiOperation({ summary: 'AI provider connection and search index status' })
  @ApiResponse({ status: 200, description: 'AI connection status retrieved' })
  async getProviderHealth() {
    const [health, last_comparison] = await Promise.all([
      this.providerHealth.snapshot(),
      this.searchIndex.lastReport(),
    ]);
    return this.responseService.success(
      { ...health, last_comparison },
      'AI connection status retrieved',
    );
  }

  /** Runs in the indexing queue; by default it only counts and spends nothing. */
  @Post('search-index/reconcile')
  @ApiOperation({
    summary: 'Compare (and optionally complete) the search index',
  })
  @ApiResponse({ status: 201, description: 'Comparison queued' })
  async reconcileSearchIndex(@Body() dto: ReconcileSearchIndexDto) {
    const check_only = dto.check_only ?? true;
    await this.searchIndex.enqueue(
      check_only,
      'http:superadmin/busqueda-inteligente',
    );
    return this.responseService.created(
      { check_only },
      'Search index comparison queued',
    );
  }

  /**
   * Internal cost report (T5, R21, R27): tokens and real USD cost in a date
   * range — overall, by store, model, tool, agent/app and flow. Super admin
   * only (class guard); never exposed to a store.
   */
  @Get('cost-report')
  @ApiOperation({
    summary: 'AI cost report (overall, store, model, tool, agent, flow)',
  })
  @ApiResponse({ status: 200, description: 'AI cost report retrieved' })
  async getCostReport(@Query() query: AICostReportQueryDto) {
    const report = await this.costReportService.getReport({
      date_from: query.date_from ? new Date(query.date_from) : undefined,
      date_to: query.date_to ? new Date(query.date_to) : undefined,
    });
    return this.responseService.success(report, 'AI cost report retrieved');
  }

  @Get('tools')
  @ApiOperation({ summary: 'Live AI tool catalog from the tool registry' })
  @ApiResponse({ status: 200, description: 'Tools retrieved' })
  async getTools() {
    const tools = await this.aiEngineConfigService.getToolsCatalog();
    return this.responseService.success(tools, 'AI tools retrieved');
  }

  @Get('jobs')
  @ApiOperation({ summary: 'AI queue overview with live job counts' })
  @ApiResponse({ status: 200, description: 'Queue overview retrieved' })
  async getJobs() {
    const overview = await this.aiEngineConfigService.getQueuesOverview();
    return this.responseService.success(
      overview,
      'AI queue overview retrieved',
    );
  }

  @Get('jobs/:queueName/:jobId')
  @ApiOperation({ summary: 'Get AI job status by queue and job id' })
  @ApiResponse({ status: 200, description: 'Job status retrieved' })
  @ApiResponse({ status: 404, description: 'Queue or job not found' })
  async getJobStatus(
    @Param('queueName') queueName: string,
    @Param('jobId') jobId: string,
  ) {
    const job = await this.aiEngineConfigService.getQueueJobStatus(
      queueName,
      jobId,
    );
    return this.responseService.success(job, 'AI job status retrieved');
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get an AI engine configuration by ID' })
  @ApiResponse({ status: 200, description: 'Configuration retrieved' })
  @ApiResponse({ status: 404, description: 'Configuration not found' })
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const config = await this.aiEngineConfigService.findOne(id);
    return this.responseService.success(
      config,
      'AI configuration retrieved successfully',
    );
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update an AI engine configuration' })
  @ApiResponse({ status: 200, description: 'Configuration updated' })
  @ApiResponse({ status: 404, description: 'Configuration not found' })
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateAIConfigDto,
  ) {
    const config = await this.aiEngineConfigService.update(id, dto);
    return this.responseService.updated(
      config,
      'AI configuration updated successfully',
    );
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete an AI engine configuration' })
  @ApiResponse({ status: 200, description: 'Configuration deleted' })
  @ApiResponse({ status: 404, description: 'Configuration not found' })
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.aiEngineConfigService.remove(id);
    return this.responseService.deleted(
      'AI configuration deleted successfully',
    );
  }

  @Post(':id/test')
  @ApiOperation({ summary: 'Test connection to an AI provider' })
  @ApiResponse({ status: 200, description: 'Test result returned' })
  async testConnection(@Param('id', ParseIntPipe) id: number) {
    const result = await this.aiEngineConfigService.testConnection(id);
    return this.responseService.success(result, 'Connection test completed');
  }
}
