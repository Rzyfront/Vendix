import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { LoyaltyCustomersService } from './cards/loyalty-customers.service';
import {
  ActivateLoyaltyProgramDto,
  AdjustLoyaltyCardDto,
  EndLoyaltyProgramDto,
  EstimateLoyaltyProgramDto,
  LoyaltyCardsQueryDto,
  LoyaltyEquivalentsDto,
  LoyaltyProductsQueryDto,
  SaveLoyaltyProgramDto,
  UpdateLoyaltyProgramDto,
  UpdateLoyaltySettingsDto,
} from './dto/loyalty-program.dto';
import { LOYALTY_ADJUST_PERMISSION, LOYALTY_MANAGE_PERMISSION, LOYALTY_READ_PERMISSION } from './loyalty.constants';
import { LoyaltyCatalogService } from './programs/loyalty-catalog.service';
import { LoyaltyProgramsService } from './programs/loyalty-programs.service';
import { cleanRules } from './programs/program-rules';
import { loyaltyActor } from './settings/loyalty-actor';
import { LoyaltyStoreSettingsService } from './settings/loyalty-store-settings.service';

/** QUI-1492 — Marketing › Fidelidad. Con el interruptor de Vendix apagado todo responde 403. */
@Controller('store/loyalty')
@UseGuards(PermissionsGuard)
export class LoyaltyController {
  constructor(
    private readonly programs: LoyaltyProgramsService,
    private readonly catalog: LoyaltyCatalogService,
    private readonly settings: LoyaltyStoreSettingsService,
    private readonly cards: LoyaltyCustomersService,
    private readonly response: ResponseService,
  ) {}

  // ── Tienda ─────────────────────────────────────────────────────────────────

  @Get('settings')
  @Permissions(LOYALTY_READ_PERMISSION)
  async readSettings() {
    return this.response.success(await this.settings.read(loyaltyActor().store_id));
  }

  @Patch('settings')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async updateSettings(@Body() dto: UpdateLoyaltySettingsDto) {
    return this.response.updated(await this.settings.update(loyaltyActor(), dto), 'Configuración guardada');
  }

  @Post('own-qr')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async ownQr() {
    return this.response.success(await this.settings.ownQr(loyaltyActor()), 'QR listo');
  }

  // ── Programa ───────────────────────────────────────────────────────────────

  @Get('program')
  @Permissions(LOYALTY_READ_PERMISSION)
  async program() {
    return this.response.success(await this.programs.overview(loyaltyActor()));
  }

  @Post('programs')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async create(@Body() dto: SaveLoyaltyProgramDto) {
    return this.response.created(await this.programs.create(loyaltyActor(), dto), 'Borrador guardado');
  }

  /** Recibe las reglas, no el programa: el costo se ve antes de guardar. */
  @Post('programs/estimate')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async estimate(@Body() { rules }: EstimateLoyaltyProgramDto) {
    const { store_id } = loyaltyActor();
    await this.programs.assertAvailable(store_id);
    return this.response.success(await this.catalog.estimate(store_id, cleanRules(rules)));
  }

  @Patch('programs/:id')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateLoyaltyProgramDto) {
    return this.response.updated(await this.programs.update(loyaltyActor(), id, dto), 'Cambios guardados');
  }

  @Post('programs/:id/activate')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async activate(@Param('id', ParseIntPipe) id: number, @Body() { accept_brand }: ActivateLoyaltyProgramDto) {
    return this.response.updated(await this.programs.activate(loyaltyActor(), id, accept_brand), 'Tarjeta activa');
  }

  @Post('programs/:id/pause')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async pause(@Param('id', ParseIntPipe) id: number) {
    return this.response.updated(await this.programs.pause(loyaltyActor(), id), 'Tarjeta en pausa');
  }

  @Post('programs/:id/end')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async end(@Param('id', ParseIntPipe) id: number, @Body() { ends_at }: EndLoyaltyProgramDto) {
    return this.response.updated(await this.programs.end(loyaltyActor(), id, ends_at), 'Fecha de fin guardada');
  }

  @Delete('programs/:id/end')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async clearEnd(@Param('id', ParseIntPipe) id: number) {
    return this.response.updated(await this.programs.clearEnd(loyaltyActor(), id), 'Fecha de fin quitada');
  }

  // ── Sedes ──────────────────────────────────────────────────────────────────

  @Get('programs/:id/stores/available')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async candidates(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.programs.candidates(loyaltyActor(), id));
  }

  @Post('programs/:id/stores')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async share(@Param('id', ParseIntPipe) id: number, @Body() dto: LoyaltyEquivalentsDto) {
    return this.response.updated(await this.programs.share(loyaltyActor(), id, dto), 'Tienda guardada');
  }

  @Delete('programs/:id/stores/:storeId')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async unshare(@Param('id', ParseIntPipe) id: number, @Param('storeId', ParseIntPipe) storeId: number) {
    return this.response.updated(await this.programs.unshare(loyaltyActor(), id, storeId), 'Tienda quitada');
  }

  // ── Para escoger ───────────────────────────────────────────────────────────

  @Get('products')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async products(@Query() { store_id, search, product_id, use }: LoyaltyProductsQueryDto) {
    const actor = loyaltyActor();
    await this.programs.assertAvailable(actor.store_id);
    if (store_id && store_id !== actor.store_id) await this.catalog.assertManages(actor, store_id);
    return this.response.success(await this.catalog.products(store_id ?? actor.store_id, search, product_id, use));
  }

  @Get('categories')
  @Permissions(LOYALTY_MANAGE_PERMISSION)
  async categories(@Query() { search }: LoyaltyProductsQueryDto) {
    const { store_id } = loyaltyActor();
    await this.programs.assertAvailable(store_id);
    return this.response.success(await this.catalog.categories(store_id, search));
  }

  // ── Clientes ───────────────────────────────────────────────────────────────

  @Get('cards')
  @Permissions(LOYALTY_READ_PERMISSION)
  async listCards(@Query() query: LoyaltyCardsQueryDto) {
    const { data, total } = await this.cards.list(loyaltyActor(), query);
    return this.response.paginated(data, total, query.page, query.limit);
  }

  @Get('cards/:id')
  @Permissions(LOYALTY_READ_PERMISSION)
  async card(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.cards.detail(loyaltyActor(), id));
  }

  @Post('cards/:id/adjust')
  @Permissions(LOYALTY_ADJUST_PERMISSION)
  async adjust(@Param('id', ParseIntPipe) id: number, @Body() dto: AdjustLoyaltyCardDto) {
    return this.response.updated(await this.cards.adjust(loyaltyActor(), id, dto), 'Ajuste guardado');
  }
}
