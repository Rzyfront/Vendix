import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Req,
  ParseIntPipe,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CustomersService } from './customers.service';
import { CustomerLookupService } from './customer-lookup.service';
import { ExternalIdentityLookupService } from './external-identity/external-identity-lookup.service';
import { ExternalCustomerLookupDto } from './dto/external-customer-lookup.dto';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { ResolveCustomerDto } from './dto/resolve-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { AddressesService } from '../addresses/addresses.service';
import { CreateCustomerLocationDto } from '../addresses/dto';
import {
  CrmSegmentQueryService,
  MANUAL_SEGMENT_FILTER,
} from './crm/segments/crm-segment-query.service';


/** `1,2,3` → `[1,2,3]`; ids invalidos se descartan en vez de romper el listado. */
const MAX_FILTER_IDS = 50;
const INT4_MAX = 2_147_483_647;

function parseIdList(raw: string | undefined): number[] {
  if (!raw) return [];
  const ids = new Set<number>();
  for (const part of raw.split(',')) {
    const id = Number(part.trim());
    // Fuera de int4 Postgres rechaza el bind y el listado daria 500.
    if (!Number.isInteger(id) || id < 1 || id > INT4_MAX) continue;
    ids.add(id);
    if (ids.size >= MAX_FILTER_IDS) break;
  }
  return [...ids];
}

@Controller('store/customers')
@UseGuards(RolesGuard, PermissionsGuard)
export class CustomersController {
  constructor(
    private readonly customersService: CustomersService,
    private readonly customerLookupService: CustomerLookupService,
    private readonly externalIdentityLookupService: ExternalIdentityLookupService,
    private readonly responseService: ResponseService,
    private readonly addressesService: AddressesService,
    private readonly segmentQuery: CrmSegmentQueryService,
  ) {}

  @Post()
  @Permissions('store:customers:create')
  create(
    @Req() req: AuthenticatedRequest,
    @Body() createCustomerDto: CreateCustomerDto,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    return this.customersService.create(req.user.store_id, createCustomerDto);
  }

  /**
   * QUI-723 — POS finalize-sale "resolver cliente" flow.
   *
   * Finds an existing customer by email (priority) or exact document pair, or
   * creates a new one if neither matches. The response includes audit flags
   * so the frontend can surface a "cliente creado/actualizado" toast.
   *
   * Permissions: write (create + update) because the operation may do either
   * — mirrors the AI write-tool precedent on the same domain.
   *
   * Validation: uses `ResolveCustomerDto` (NOT `CreateCustomerDto`) so the
   * strict `document_number` regex doesn't block the lookup phase. The
   * service delegates to `create()` if a new row is needed, which goes
   * through its own strict validation at the create endpoint.
   */
  @Post('resolve')
  @Permissions('store:customers:create', 'store:customers:update')
  async resolve(
    @Req() req: AuthenticatedRequest,
    @Body() dto: ResolveCustomerDto,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    if (!req.user.organization_id)
      throw new Error('Organization context required');
    const result = await this.customersService.findOrCreateByEmailOrDocument(
      req.user.store_id,
      dto,
    );
    // QUI-1217: the permissions the cashier captured (absent = unchanged).
    if (result.customer?.id) {
      await this.customersService.recordCustomerConsent(
        req.user.store_id,
        result.customer.id,
        dto,
        dto.consent_source ?? 'pos',
      );
    }
    return this.responseService.success(
      result,
      result.was_created
        ? 'Cliente creado exitosamente'
        : result.was_updated
          ? 'Cliente actualizado exitosamente'
          : 'Cliente encontrado',
    );
  }

  @Get()
  @Permissions('store:customers:read')
  findAll(
    @Req() req: AuthenticatedRequest,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('state_province') stateProvince?: string,
    @Query('city') city?: string,
    @Query('tag_ids') tagIds?: string,
    @Query('segment_ids') segmentIds?: string,
    @Query('import_run') importRun?: string,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    const pageNum = page ? parseInt(page, 10) : 1;
    const limitNum = limit ? parseInt(limit, 10) : 20;
    return this.resolveFiltersAndList(req.user.store_id, {
      search,
      page: pageNum,
      limit: limitNum,
      state_province: stateProvince,
      city,
      tag_ids: parseIdList(tagIds),
      segment_ids: parseIdList(segmentIds),
      // Vacío = sin filtro, como los demás.
      ...(importRun ? { import_run: importRun } : {}),
    });
  }

  /**
   * Valores vivos de los filtros del listado: solo las etiquetas con al menos
   * un cliente y los segmentos que pueden devolver clientes. Vacio = el
   * frontend no pinta ese filtro.
   */
  @Get('filter-options')
  @Permissions('store:customers:read')
  filterOptions(@Req() req: AuthenticatedRequest) {
    if (!req.user.store_id) throw new Error('Store context required');
    return this.customersService.filterOptions(req.user.store_id);
  }

  /**
   * Traduce los ids de segmento a clientes con el compilador de reglas del CRM
   * (misma evaluacion que campanas y segmentos) y delega el listado. Varios
   * segmentos se unen: basta con cumplir uno.
   */
  private async resolveFiltersAndList(
    storeId: number,
    query: {
      search?: string;
      page: number;
      limit: number;
      state_province?: string;
      city?: string;
      tag_ids: number[];
      segment_ids: number[];
      import_run?: string;
    },
  ) {
    const { segment_ids: segmentIds, ...rest } = query;
    if (segmentIds.length === 0) {
      return this.customersService.findAll(storeId, rest);
    }

    const saved = await this.prismaSegments(storeId, segmentIds);
    const ids = new Set<number>();
    const now = new Date();
    for (const segment of saved) {
      const resolved = await this.segmentQuery.resolveSaved(segment, now);
      for (const id of await this.segmentQuery.memberIds(resolved)) {
        ids.add(id);
      }
    }
    return this.customersService.findAll(storeId, {
      ...rest,
      customer_ids: [...ids],
    });
  }

  /** Segmentos DE ESTA tienda; un id ajeno se ignora, nunca se evalua. */
  private async prismaSegments(storeId: number, segmentIds: number[]) {
    const rows = await this.customersService.segmentsOfStore(storeId, segmentIds);
    return rows.map((row) => ({
      id: row.id,
      filter: row.filter ?? MANUAL_SEGMENT_FILTER,
      is_dynamic: row.is_dynamic,
    }));
  }

  @Get('lookup')
  @Permissions('store:customers:read')
  async lookupByDocument(
    @Req() req: AuthenticatedRequest,
    @Query('document_number') documentNumber: string,
    @Query('document_type') documentType?: string,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    if (!req.user.organization_id)
      throw new Error('Organization context required');
    const result = await this.customerLookupService.lookupByDocument(
      req.user.store_id,
      req.user.organization_id,
      documentNumber,
      documentType,
    );
    return this.responseService.success(result);
  }

  /**
   * Consulta en vivo a fuentes públicas (RUES, SECOP II, SECOP Integrado, RNT)
   * en paralelo, con prioridad RUES > SECOP II > SECOP contratos > RNT, cuando el documento no existe en la
   * organización. Lectura pura: no crea ni vincula ningún cliente.
   * Nunca responde 5xx por caída de la fuente (`unavailable: true`).
   */
  @Get('lookup/external')
  @Permissions('store:customers:read')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  async lookupExternal(@Query() query: ExternalCustomerLookupDto) {
    const result = await this.externalIdentityLookupService.lookup(query.document_number);
    return this.responseService.success(result);
  }

  @Get('top')
  @Permissions('store:customers:read')
  async getTopCustomers(
    @Req() req: AuthenticatedRequest,
    @Query('limit') limit?: string,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    const n = Math.min(Math.max(parseInt(limit ?? '5', 10) || 5, 1), 20);
    const result = await this.customersService.getTopCustomers(
      req.user.store_id,
      n,
    );
    return this.responseService.success(
      result,
      'Top clientes obtenidos exitosamente',
    );
  }

  /**
   * Nueva ubicación/establecimiento de un cliente existente (mismo NIT o
   * cédula, otra sede). El cliente ya debe estar en la tienda; no duplica una
   * dirección ya registrada.
   */
  @Post(':id/locations')
  @Permissions('store:customers:update')
  async addLocation(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateCustomerLocationDto,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    await this.customersService.assertStoreCustomer(req.user.store_id, id);
    const result = await this.addressesService.addCustomerLocation(id, dto);
    return this.responseService.success(
      result,
      result.created
        ? 'Ubicación agregada al cliente'
        : 'La ubicación ya estaba registrada',
    );
  }

  @Get(':id')
  @Permissions('store:customers:read')
  findOne(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseIntPipe) id: number,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    return this.customersService.findOne(req.user.store_id, id);
  }

  /**
   * Tarifa preferencial vigente del cliente en esta tienda. El POS y el
   * detalle de la orden la consultan al elegir cliente para preguntar si se
   * aplica (`price_tier: null` = no hay nada que preguntar).
   */
  @Get(':id/price-tier')
  @Permissions('store:customers:read')
  async getPriceTier(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseIntPipe) id: number,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    const result = await this.customersService.getCustomerPriceTier(
      req.user.store_id,
      id,
    );
    return this.responseService.success(result);
  }

  /**
   * QUI-1255 — «Editar» del cliente desde el checkout del POS. Mismo permiso
   * y misma escritura que `PATCH :id`, más el bloqueo del registro compartido
   * «Consumidor final» (ver `CustomersService.quickEdit`). La tienda sale del
   * JWT, nunca del cuerpo.
   */
  @Patch(':id/quick-edit')
  @Permissions('store:customers:update')
  quickEdit(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() updateCustomerDto: UpdateCustomerDto,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    return this.customersService.quickEdit(
      req.user.store_id,
      id,
      updateCustomerDto,
    );
  }

  @Patch(':id')
  @Permissions('store:customers:update')
  update(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() updateCustomerDto: UpdateCustomerDto,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    return this.customersService.update(
      req.user.store_id,
      id,
      updateCustomerDto,
    );
  }

  @Delete(':id')
  @Permissions('store:customers:delete')
  remove(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseIntPipe) id: number,
  ) {
    if (!req.user.store_id) throw new Error('Store context required');
    return this.customersService.remove(req.user.store_id, id);
  }

  @Get('stats/store/:storeId')
  @Permissions('store:customers:read')
  async getCustomerStats(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    if (storeId !== req.user.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    }
    try {
      const result = await this.customersService.getStats(storeId);
      return this.responseService.success(
        result,
        'Estadísticas de clientes obtenidas exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener las estadísticas de clientes',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }
}
