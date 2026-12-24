import { Body, Controller, Get, Param, ParseIntPipe, Post, Query, Header, UseInterceptors } from '@nestjs/common';
import { ImageSizesInterceptor } from '@common/public-images/image-sizes.interceptor';
import { Throttle } from '@nestjs/throttler';
import { CatalogService } from './catalog.service';
import { ServicePlanPublicService } from './service-plan-public.service';
import { CatalogQueryDto } from './dto/catalog-query.dto';
import { PlanQuoteDto } from './dto/plan-quote.dto';
import { Public } from '@common/decorators/public.decorator';

@Controller('ecommerce/catalog')
@UseInterceptors(ImageSizesInterceptor)
export class CatalogController {
  constructor(
    private readonly catalog_service: CatalogService,
    private readonly servicePlanPublic: ServicePlanPublicService,
  ) {}

  // D.3 (F-047, ERR-22): 100 req/min por IP (mismo techo que /public/plans).
  // El guard global llavea por IP real; excedido ⇒ 429 + RATE_LIMIT_001.
  @Public()
  @Throttle({ default: { limit: 100, ttl: 60000 } })
  @Get()
  @Header('Cache-Control', 'no-store')
  async getProducts(@Query() query: CatalogQueryDto) {
    // store_id se resuelve automáticamente desde el dominio por DomainResolverMiddleware
    const result = await this.catalog_service.getProducts(query);
    return { success: true, ...result };
  }

  @Public()
  @Get('categories')
  @Header('Cache-Control', 'no-store')
  async getCategories(
    @Query('with_products') with_products?: string,
    @Query('mark_products') mark_products?: string,
  ) {
    // store_id se resuelve automáticamente desde el dominio por DomainResolverMiddleware
    // QUI-1292: `with_products=true` deja solo las categorías con productos visibles.
    const data = await this.catalog_service.getCategories({
      with_products: with_products === 'true',
      // Todas las categorías, marcadas con `has_products`.
      mark_products: mark_products === 'true',
    });
    return { success: true, data };
  }

  @Public()
  @Get('brands')
  @Header('Cache-Control', 'no-store')
  async getBrands() {
    // store_id se resuelve automáticamente desde el dominio por DomainResolverMiddleware
    const data = await this.catalog_service.getBrands();
    return { success: true, data };
  }

  @Public()
  @Get('config/public')
  @Header('Cache-Control', 'no-store')
  async getPublicConfig() {
    const data = await this.catalog_service.getPublicConfig();
    return { success: true, data };
  }

  @Public()
  @Get('menus')
  @Header('Cache-Control', 'no-store')
  async getMenus() {
    // store_id se resuelve automáticamente desde el dominio por DomainResolverMiddleware.
    // Devuelve cartas activas con disponibilidad por horario; vacío si la
    // tienda no es de industria restaurant. Independiente del catálogo.
    const data = await this.catalog_service.getPublicMenus();
    return { success: true, data };
  }

  /**
   * QUI-1060 F2: ficha pública de un plan de varios días (duración, eventos
   * abiertos con cupos, precio por grupo e itinerario público). Nunca expone
   * costos, responsables ni contactos de terceros.
   */
  @Public()
  @Throttle({ default: { limit: 100, ttl: 60000 } })
  @Get('plans/:productId')
  @Header('Cache-Control', 'no-store')
  async getServicePlan(@Param('productId', ParseIntPipe) productId: number) {
    const data = await this.servicePlanPublic.getPublicPlan(productId);
    return { success: true, data };
  }

  /**
   * Cotiza un plan para un grupo (y evento o fecha): el precio sale del servidor
   * con la misma regla que la reserva; el cliente no manda precio.
   */
  @Public()
  @Throttle({ default: { limit: 100, ttl: 60000 } })
  @Post('plans/:productId/quote')
  @Header('Cache-Control', 'no-store')
  async quoteServicePlan(
    @Param('productId', ParseIntPipe) productId: number,
    @Body() body: PlanQuoteDto,
  ) {
    const data = await this.servicePlanPublic.quotePlan(productId, body);
    return { success: true, data };
  }

  @Public()
  @Get(':slug')
  @Header('Cache-Control', 'no-store')
  async getProductBySlug(@Param('slug') slug: string) {
    // store_id se resuelve automáticamente desde el dominio por DomainResolverMiddleware
    const data = await this.catalog_service.getProductBySlug(slug);
    return { success: true, data };
  }
}
