import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  ParseIntPipe,
} from '@nestjs/common';
import { StoreUsersService } from './store-users.service';
import { StoreUserManagementService } from './store-user-management.service';
import {
  QueryStoreUsersDto,
  QueryStoreUsersLookupDto,
  QueryStaffLookupDto,
  QuerySellerByCodeDto,
  CreateStoreUserDto,
  UpdateStoreUserDto,
  ResetPasswordStoreUserDto,
  UpdateUserRolesDto,
  UpdateUserPanelUIDto,
  SetCarrierTariffDto,
  SetAppTypeDto,
} from './dto';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { UsernameAvailabilityQueryDto } from '@common/dto/username-availability-query.dto';

@Controller('store/users')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class StoreUsersController {
  constructor(
    private readonly storeUsersService: StoreUsersService,
    private readonly storeUserManagementService: StoreUserManagementService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:users:read')
  async findAll(@Query() query: QueryStoreUsersLookupDto) {
    const result = await this.storeUsersService.findAll(query);
    return this.responseService.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  /**
   * B9 — name-only staff picker for `store:pos:access` contexts (waiter-tip
   * attribution in the POS payment collector). Gated by `store:pos:access`
   * instead of `store:users:read` so cashier/waiter (who lack the latter,
   * per the permission seed's "solo owner/admin" comment) can search staff
   * without being granted the full store-users management surface.
   */
  @Get('staff-lookup')
  @Permissions('store:pos:access')
  async staffLookup(@Query() query: QueryStaffLookupDto) {
    const result = await this.storeUsersService.staffLookup(query);
    return this.responseService.success(result);
  }

  /**
   * QUI-1284 — nombre del dueño de un código de vendedor, para confirmarlo en el
   * cobro. Solo personal activo de la tienda en contexto; devuelve id y nombre.
   */
  @Get('seller-by-code')
  @Permissions('store:pos:access')
  async sellerByCode(@Query() query: QuerySellerByCodeDto) {
    const result = await this.storeUsersService.sellerByCode(query.code);
    return this.responseService.success(result);
  }

  /**
   * QUI-1284 — nombres del personal (también inactivo) para filtrar reportes.
   * Lo protege el permiso de los reportes: quien los ve no siempre administra
   * usuarios. Devuelve solo id y nombre.
   */
  @Get('report-people')
  @Permissions('store:analytics:read')
  async reportPeople() {
    const result = await this.storeUsersService.reportPeople();
    return this.responseService.success(result);
  }

  // ─── Management Endpoints ───────────────────────────────────────────

  @Get('management/stats')
  @Permissions('store:users:read')
  async getStats() {
    const result = await this.storeUserManagementService.getStats();
    return this.responseService.success(result);
  }

  // Declared before `management/:id` so the literal segment wins the route.
  @Get('management/username-availability')
  @Permissions('store:users:create', 'store:users:update')
  async managementUsernameAvailability(
    @Query() query: UsernameAvailabilityQueryDto,
  ) {
    const result =
      await this.storeUserManagementService.checkUsernameAvailability(
        query.username,
        query.exclude_user_id,
      );
    return this.responseService.success(result);
  }

  @Get('management')
  @Permissions('store:users:read')
  async managementFindAll(@Query() query: QueryStoreUsersDto) {
    const result = await this.storeUserManagementService.findAll(query);
    return this.responseService.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Get('management/:id')
  @Permissions('store:users:read')
  async managementFindOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.storeUserManagementService.findOne(id);
    return this.responseService.success(result);
  }

  @Post('management')
  @Permissions('store:users:create')
  async managementCreate(@Body() dto: CreateStoreUserDto) {
    const result = await this.storeUserManagementService.create(dto);
    return this.responseService.success(result, 'User created successfully');
  }

  @Patch('management/:id')
  @Permissions('store:users:update')
  async managementUpdate(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateStoreUserDto,
  ) {
    const result = await this.storeUserManagementService.update(id, dto);
    return this.responseService.success(result, 'User updated successfully');
  }

  @Post('management/:id/deactivate')
  @Permissions('store:users:update')
  async managementDeactivate(@Param('id', ParseIntPipe) id: number) {
    const result = await this.storeUserManagementService.deactivate(id);
    return this.responseService.success(
      result,
      'User deactivated successfully',
    );
  }

  @Post('management/:id/reactivate')
  @Permissions('store:users:update')
  async managementReactivate(@Param('id', ParseIntPipe) id: number) {
    const result = await this.storeUserManagementService.reactivate(id);
    return this.responseService.success(
      result,
      'User reactivated successfully',
    );
  }

  @Patch('management/:id/roles')
  @Permissions('store:users:update')
  async managementUpdateRoles(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateUserRolesDto,
  ) {
    const result = await this.storeUserManagementService.updateRoles(id, dto);
    return this.responseService.success(result, 'Roles updated successfully');
  }

  @Patch('management/:id/panel-ui')
  @Permissions('store:users:update')
  async managementUpdatePanelUI(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateUserPanelUIDto,
  ) {
    const result = await this.storeUserManagementService.updatePanelUI(id, dto);
    return this.responseService.success(
      result,
      'Panel UI updated successfully',
    );
  }

  @Post('management/:id/reset-password')
  @Permissions('store:users:update')
  async managementResetPassword(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ResetPasswordStoreUserDto,
  ) {
    await this.storeUserManagementService.resetPassword(id, dto);
    return this.responseService.success(null, 'Password reset successfully');
  }

  // Vendix Repartos (B8): tarifa configurable por repartidor. Persiste en
  // user_settings.config.carrier_tariff vía MERGE (no pisa el resto del config).
  @Patch('management/:id/carrier-tariff')
  @Permissions('store:users:update')
  async managementSetCarrierTariff(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SetCarrierTariffDto,
  ) {
    const result = await this.storeUserManagementService.setCarrierTariff(
      id,
      dto,
    );
    return this.responseService.success(
      result,
      'Carrier tariff updated successfully',
    );
  }

  // Vendix Repartos: setear manualmente el app_type del usuario (STORE_ADMIN |
  // STORE_DELIVERY). Desacoplado del rol carrier — mover a la app de reparto es
  // una acción explícita. El servicio exige rol carrier para STORE_DELIVERY.
  @Patch('management/:id/app-type')
  @Permissions('store:users:update')
  async managementSetAppType(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SetAppTypeDto,
  ) {
    const result = await this.storeUserManagementService.setAppType(id, dto);
    return this.responseService.success(
      result,
      'App type updated successfully',
    );
  }
}
