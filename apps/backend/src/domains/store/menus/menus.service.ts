import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { StorefrontPriceService } from '../../ecommerce/shared/services/storefront-price.service';
import {
  CreateMenuDto,
  UpdateMenuDto,
  MenuQueryDto,
} from './dto';

@Injectable()
export class MenusService {
  constructor(
    private prisma: StorePrismaService,
    private readonly s3Service: S3Service,
    private readonly storefrontPrice: StorefrontPriceService,
  ) {}

  private requireStoreId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  async create(dto: CreateMenuDto) {
    const storeId = this.requireStoreId();
    const dup = await this.prisma.menus.findFirst({
      where: { store_id: storeId, name: dto.name },
    });
    if (dup) throw new VendixHttpException(ErrorCodes.MENU_DUP_NAME);
    return this.prisma.menus.create({
      data: {
        store_id: storeId,
        name: dto.name,
        is_active: dto.is_active ?? true,
        updated_at: new Date(),
      },
    });
  }

  async findAll(query: MenuQueryDto) {
    const storeId = this.requireStoreId();
    const { page = 1, limit = 20, search, is_active } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.menusWhereInput = {
      store_id: storeId,
      ...(is_active !== undefined && { is_active }),
      ...(search && { name: { contains: search, mode: 'insensitive' } }),
    };

    const [data, total] = await Promise.all([
      this.prisma.menus.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ is_active: 'desc' }, { name: 'asc' }],
        include: {
          _count: { select: { sections: true, availability_windows: true } },
        },
      }),
      this.prisma.menus.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: number) {
    const storeId = this.requireStoreId();
    const menu = await this.prisma.menus.findFirst({
      where: { id, store_id: storeId },
    });
    if (!menu) throw new VendixHttpException(ErrorCodes.MENU_NOT_FOUND);
    return menu;
  }

  /**
   * Returns the full menu graph for a single menu: sections → items → product
   * snapshot, plus the menu-level availability windows. Used by the builder
   * page and the public carta endpoints.
   */
  async findFull(id: number) {
    const storeId = this.requireStoreId();
    const menu = await this.prisma.menus.findFirst({
      where: { id, store_id: storeId },
      include: {
        availability_windows: {
          where: { menu_id: id, menu_section_id: null },
          orderBy: [{ day_of_week: 'asc' }, { start_time: 'asc' }],
        },
        sections: {
          orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
          include: {
            availability_windows: {
              orderBy: [{ day_of_week: 'asc' }, { start_time: 'asc' }],
            },
            items: {
              orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    sku: true,
                    base_price: true,
                    is_sellable: true,
                    is_combo: true,
                    state: true,
                    stock_unit: true,
                    // QUI-862: insumos del precio final. Son los mismos que lee
                    // la carta publica (`CatalogService.getPublicMenus`) para
                    // cotizar `final_price`; solo se usan para cotizar y no
                    // salen en la respuesta.
                    sale_price: true,
                    is_on_sale: true,
                    track_inventory: true,
                    product_tax_assignments: {
                      include: {
                        tax_categories: { include: { tax_rates: true } },
                      },
                    },
                    // La imagen vive en product_images (1:N), no en una columna.
                    // Traemos la principal (is_main) y, en su defecto, la de menor
                    // sort_order; luego la aplanamos a `image_url` para el builder.
                    product_images: {
                      select: { image_url: true },
                      orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
                      take: 1,
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!menu) throw new VendixHttpException(ErrorCodes.MENU_NOT_FOUND);

    // Aplana la imagen principal de cada producto (product_images[0]) a un
    // campo plano `image_url`, contrato que consume el builder de la carta.
    //
    // La key cruda de S3 se FIRMA antes de responder: el contrato S3 de Vendix
    // guarda key en DB y firma al leer (ver `vendix-s3-storage`). Sin firmar,
    // el <img> del builder no resuelve el recurso y cae al placeholder por
    // defecto (QUI-643). `signUrl` es async, por eso los dos niveles de map
    // pasan por `Promise.all`: un await dentro de un `.map()` síncrono
    // devolvería `Promise[]` serializado como `{}`, no la URL.
    //
    // QUI-862: `final_price` es el precio que ve el cliente en la carta
    // publica (con impuestos y oferta vigente). Sale del MISMO resolver que
    // usa `CatalogService.getPublicMenus` (`resolveCatalogFinalPrice`, sin
    // presentacion: la carta publica tampoco la hidrata), para que el builder
    // y la vitrina nunca muestren cifras distintas del mismo plato. Los
    // insumos de la cotizacion se quitan de la respuesta: el contrato del
    // builder solo gana `final_price`.
    return {
      ...menu,
      sections: await Promise.all(
        menu.sections.map(async (section) => ({
          ...section,
          items: await Promise.all(
            section.items.map(async (item) => {
              if (!item.product) return item;
              const {
                product_images,
                product_tax_assignments,
                sale_price,
                is_on_sale,
                track_inventory,
                ...productRest
              } = item.product;
              return {
                ...item,
                product: {
                  ...productRest,
                  image_url:
                    (await this.s3Service.signUrl(
                      product_images?.[0]?.image_url,
                    )) ?? null,
                  final_price: this.storefrontPrice.resolveCatalogFinalPrice(
                    item.product,
                  ),
                },
              };
            }),
          ),
        })),
      ),
    };
  }

  async update(id: number, dto: UpdateMenuDto) {
    await this.findOne(id);
    if (dto.name !== undefined) {
      const storeId = this.requireStoreId();
      const dup = await this.prisma.menus.findFirst({
        where: {
          store_id: storeId,
          name: dto.name,
          NOT: { id },
        },
      });
      if (dup) throw new VendixHttpException(ErrorCodes.MENU_DUP_NAME);
    }
    return this.prisma.menus.update({
      where: { id },
      data: { ...dto, updated_at: new Date() },
    });
  }

  async softDelete(id: number) {
    await this.findOne(id);
    return this.prisma.menus.update({
      where: { id },
      data: { is_active: false, updated_at: new Date() },
    });
  }

  /**
   * Aggregate stats for the menu list page (# active menus, # sections,
   * # products listed in carta). Caller is expected to invoke inside a
   * store scope.
   */
  async getStats() {
    const storeId = this.requireStoreId();
    const [menus, sections, items] = await Promise.all([
      this.prisma.menus.findMany({
        where: { store_id: storeId },
        select: { id: true, is_active: true },
      }),
      this.prisma.menu_sections.findMany({
        where: { store_id: storeId },
        select: { id: true },
      }),
      this.prisma.menu_section_items.findMany({
        where: { menu_section: { store_id: storeId } },
        select: { id: true },
      }),
    ]);
    return {
      total_menus: menus.length,
      active_menus: menus.filter((m) => m.is_active).length,
      total_sections: sections.length,
      total_section_items: items.length,
    };
  }
}
