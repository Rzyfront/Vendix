import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { BulkImportService } from './services/bulk-import.service';
import {
  BulkApplySessionDto,
  BulkDryRunDto,
  BulkMapColumnsDto,
} from './dto/bulk-import.dto';
import { AgentImportGuard } from '../imports/vex/agent-import.guard';
import { AgentImportRowsInterceptor } from '../imports/vex/agent-import-rows.interceptor';

/**
 * Generic bulk-import controller (F1 + F2).
 *
 * - Read-only endpoints: `map-columns`, `sessions/:sessionId`, and the per-entity
 *   `dry-run` endpoints validate and stage sessions in Redis without writing any
 *   business rows.
 * - Apply endpoints (`apply`): each route declares the EXACT live permission
 *   for its entity so `ApiCatalogService` + `write_endpoint` enforce
 *   `permissions ∩ role` and human confirmation before any persistence.
 */
@ApiTags('Store Bulk Import')
@Controller('store/bulk-import')
@UseGuards(PermissionsGuard)
export class BulkImportController {
  constructor(
    private readonly bulkImportService: BulkImportService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({
    summary: 'Inspeccionar encabezados y proponer mapeo de columnas sin escribir',
  })
  @Post('map-columns')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  async mapColumns(@Body() dto: BulkMapColumnsDto) {
    const result = await this.bulkImportService.mapColumns(dto);
    return this.responseService.success(result);
  }

  @ApiOperation({
    summary: 'Consultar el estado y avance de una sesión de carga masiva',
  })
  @Get('sessions/:sessionId')
  async getSessionStatus(@Param('sessionId') sessionId: string) {
    const result = await this.bulkImportService.getSessionStatus(sessionId);
    return this.responseService.success(result);
  }

  // ── Products (including F7 variants) ───────────────────────────────────────

  @ApiOperation({
    summary: 'Validar carga masiva de productos y variantes sin escribir',
  })
  @Post('products/dry-run')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  @Permissions('store:products:create')
  async dryRunProducts(@Body() dto: BulkDryRunDto) {
    const session = await this.bulkImportService.dryRun('products', dto);
    return this.responseService.success(
      this.bulkImportService.formatSessionForAgent(session),
    );
  }

  @ApiOperation({
    summary: 'Aplicar una sesión validada de carga masiva de productos (máx. 500)',
  })
  @Post('products/apply')
  @AgentImportGuard('rows', { context: 'products' })
  @UseInterceptors(AgentImportRowsInterceptor)
  @HttpCode(HttpStatus.OK)
  @Permissions('store:products:create')
  async applyProducts(
    @Body() dto: BulkApplySessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.bulkImportService.apply(
      'products',
      'store/bulk-import/products/apply',
      dto,
      req.user,
    );
    return this.responseService.success(result);
  }

  // ── Customers ──────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Validar carga masiva de clientes sin escribir',
  })
  @Post('customers/dry-run')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  @Permissions('store:customers:create')
  async dryRunCustomers(@Body() dto: BulkDryRunDto) {
    const session = await this.bulkImportService.dryRun('customers', dto);
    return this.responseService.success(
      this.bulkImportService.formatSessionForAgent(session),
    );
  }

  @ApiOperation({
    summary: 'Aplicar una sesión validada de carga masiva de clientes (máx. 500)',
  })
  @Post('customers/apply')
  @AgentImportGuard('rows', { context: 'customers' })
  @UseInterceptors(AgentImportRowsInterceptor)
  @HttpCode(HttpStatus.OK)
  @Permissions('store:customers:create')
  async applyCustomers(
    @Body() dto: BulkApplySessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.bulkImportService.apply(
      'customers',
      'store/bulk-import/customers/apply',
      dto,
      req.user,
    );
    return this.responseService.success(result);
  }

  // ── Suppliers (F2) ─────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Validar carga masiva de proveedores sin escribir',
  })
  @Post('suppliers/dry-run')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  @Permissions('store:inventory:suppliers:create')
  async dryRunSuppliers(@Body() dto: BulkDryRunDto) {
    const session = await this.bulkImportService.dryRun('suppliers', dto);
    return this.responseService.success(
      this.bulkImportService.formatSessionForAgent(session),
    );
  }

  @ApiOperation({
    summary: 'Aplicar una sesión validada de carga masiva de proveedores (máx. 500)',
  })
  @Post('suppliers/apply')
  @AgentImportGuard('rows', { context: 'suppliers' })
  @UseInterceptors(AgentImportRowsInterceptor)
  @HttpCode(HttpStatus.OK)
  @Permissions('store:inventory:suppliers:create')
  async applySuppliers(
    @Body() dto: BulkApplySessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.bulkImportService.apply(
      'suppliers',
      'store/bulk-import/suppliers/apply',
      dto,
      req.user,
    );
    return this.responseService.success(result);
  }

  // ── Menu Items & Sections (F2) ─────────────────────────────────────────────

  @ApiOperation({
    summary: 'Validar carga masiva de platos, menús y secciones sin escribir',
  })
  @Post('menu-items/dry-run')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  @Permissions('store:menus:update')
  async dryRunMenuItems(@Body() dto: BulkDryRunDto) {
    const session = await this.bulkImportService.dryRun('menu_items', dto);
    return this.responseService.success(
      this.bulkImportService.formatSessionForAgent(session),
    );
  }

  @ApiOperation({
    summary: 'Aplicar una sesión validada de carga masiva de platos y secciones (máx. 500)',
  })
  @Post('menu-items/apply')
  @AgentImportGuard('rows', { context: 'menu_items' })
  @UseInterceptors(AgentImportRowsInterceptor)
  @HttpCode(HttpStatus.OK)
  @Permissions('store:menus:update')
  async applyMenuItems(
    @Body() dto: BulkApplySessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.bulkImportService.apply(
      'menu_items',
      'store/bulk-import/menu-items/apply',
      dto,
      req.user,
    );
    return this.responseService.success(result);
  }

  // ── Recipes & Ingredients (F2) ─────────────────────────────────────────────

  @ApiOperation({
    summary: 'Validar carga masiva de recetas e ingredientes sin escribir',
  })
  @Post('recipes/dry-run')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  @Permissions('store:recipes:create')
  async dryRunRecipes(@Body() dto: BulkDryRunDto) {
    const session = await this.bulkImportService.dryRun('recipes', dto);
    return this.responseService.success(
      this.bulkImportService.formatSessionForAgent(session),
    );
  }

  @ApiOperation({
    summary: 'Aplicar una sesión validada de carga masiva de recetas (máx. 500)',
  })
  @Post('recipes/apply')
  @AgentImportGuard('rows', { context: 'recipes' })
  @UseInterceptors(AgentImportRowsInterceptor)
  @HttpCode(HttpStatus.OK)
  @Permissions('store:recipes:create')
  async applyRecipes(
    @Body() dto: BulkApplySessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.bulkImportService.apply(
      'recipes',
      'store/bulk-import/recipes/apply',
      dto,
      req.user,
    );
    return this.responseService.success(result);
  }

  // ── Services: Plans & Stations (F2) ────────────────────────────────────────

  @ApiOperation({
    summary: 'Validar carga masiva de planes de servicio o estaciones sin escribir',
  })
  @Post('services/dry-run')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  @Permissions('store:products:create')
  async dryRunServices(@Body() dto: BulkDryRunDto) {
    const session = await this.bulkImportService.dryRun('services', dto);
    return this.responseService.success(
      this.bulkImportService.formatSessionForAgent(session),
    );
  }

  @ApiOperation({
    summary: 'Aplicar una sesión validada de carga masiva de planes de servicio (máx. 500)',
  })
  @Post('services/apply')
  @AgentImportGuard('rows', { context: 'services' })
  @UseInterceptors(AgentImportRowsInterceptor)
  @HttpCode(HttpStatus.OK)
  @Permissions('store:products:create')
  async applyServices(
    @Body() dto: BulkApplySessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.bulkImportService.apply(
      'services',
      'store/bulk-import/services/apply',
      dto,
      req.user,
    );
    return this.responseService.success(result);
  }

  @ApiOperation({
    summary: 'Aplicar una sesión validada de carga masiva de estaciones de servicio (máx. 500)',
  })
  @Post('service-stations/apply')
  @AgentImportGuard('rows', { context: 'service_stations' })
  @UseInterceptors(AgentImportRowsInterceptor)
  @HttpCode(HttpStatus.OK)
  @Permissions('store:reservations:update')
  async applyServiceStations(
    @Body() dto: BulkApplySessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.bulkImportService.apply(
      'services',
      'store/bulk-import/service-stations/apply',
      dto,
      req.user,
    );
    return this.responseService.success(result);
  }

  // ── Employees ──────────────────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Validar carga masiva de empleados de nómina sin escribir',
  })
  @Post('employees/dry-run')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  @Permissions('store:payroll:employees:bulk:upload')
  async dryRunEmployees(@Body() dto: BulkDryRunDto) {
    const session = await this.bulkImportService.dryRun('employees', dto);
    return this.responseService.success(
      this.bulkImportService.formatSessionForAgent(session),
    );
  }

  @ApiOperation({
    summary: 'Aplicar una sesión validada de carga masiva de empleados (máx. 500)',
  })
  @Post('employees/apply')
  @AgentImportGuard('rows', { context: 'employees' })
  @UseInterceptors(AgentImportRowsInterceptor)
  @HttpCode(HttpStatus.OK)
  @Permissions('store:payroll:employees:bulk:upload')
  async applyEmployees(
    @Body() dto: BulkApplySessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.bulkImportService.apply(
      'employees',
      'store/bulk-import/employees/apply',
      dto,
      req.user,
    );
    return this.responseService.success(result);
  }

  // ── Memberships / Socios ───────────────────────────────────────────────────

  @ApiOperation({
    summary: 'Validar carga masiva de socios y membresías sin escribir',
  })
  @Post('memberships/dry-run')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  @Permissions('store:memberships:bulk_import')
  async dryRunMemberships(@Body() dto: BulkDryRunDto) {
    const session = await this.bulkImportService.dryRun('memberships', dto);
    return this.responseService.success(
      this.bulkImportService.formatSessionForAgent(session),
    );
  }

  @ApiOperation({
    summary: 'Aplicar una sesión validada de carga masiva de socios (máx. 500)',
  })
  @Post('memberships/apply')
  @AgentImportGuard('rows', { context: 'memberships' })
  @UseInterceptors(AgentImportRowsInterceptor)
  @HttpCode(HttpStatus.OK)
  @Permissions('store:memberships:bulk_import')
  async applyMemberships(
    @Body() dto: BulkApplySessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const result = await this.bulkImportService.apply(
      'memberships',
      'store/bulk-import/memberships/apply',
      dto,
      req.user,
    );
    return this.responseService.success(result);
  }
}
