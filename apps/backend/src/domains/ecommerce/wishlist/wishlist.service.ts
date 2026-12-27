import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { EcommercePrismaService } from '../../../prisma/services/ecommerce-prisma.service';
import { AddToWishlistDto } from './dto/wishlist.dto';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { S3Service } from '@common/services/s3.service';
import { RequestContextService } from '@common/context/request-context.service';
import { applyServicePriceFactor } from '@common/utils/service-rules.util';

@Injectable()
export class WishlistService {
  constructor(
    private readonly prisma: EcommercePrismaService,
    private readonly s3Service: S3Service,
  ) {}

  async getWishlist() {
    // store_id y user_id se aplican automáticamente por EcommercePrismaService
    let wishlist = await this.prisma.wishlists.findFirst({
      include: {
        wishlist_items: {
          include: {
            product: {
              include: {
                product_images: {
                  where: { is_main: true },
                  take: 1,
                },
              },
            },
            product_variant: true,
          },
        },
      },
    });

    if (!wishlist) {
      // store_id y user_id se inyectan automáticamente
      wishlist = await this.prisma.wishlists.create({
        data: {},
        include: {
          wishlist_items: {
            include: {
              product: {
                include: {
                  product_images: {
                    where: { is_main: true },
                    take: 1,
                  },
                },
              },
              product_variant: true,
            },
          },
        },
      });
    }

    return this.mapWishlistToResponse(wishlist, await this.hidesStock());
  }

  async addItem(dto: AddToWishlistDto) {
    // store_id se aplica automáticamente al buscar productos
    // Validate product exists and is available for ecommerce
    const product = await this.prisma.products.findFirst({
      where: {
        id: dto.product_id,
        state: 'active',
        available_for_ecommerce: true,
        is_ingredient: false,
        // Insumo / Uso interno: nunca en la tienda en línea.
        usage_nature: 'sale',
        // Hotelería (R5): las noches "Noche – {tipo}" se cobran desde la cuenta
        // del huésped, nunca se venden en la tienda en línea.
        lodging_unit_type: { is: null },
      },
    });

    if (!product) {
      throw new VendixHttpException(ErrorCodes.ECOM_PRODUCT_002);
    }

    // Get or create wishlist (store_id y user_id se aplican automáticamente)
    let wishlist = await this.prisma.wishlists.findFirst({});

    if (!wishlist) {
      // store_id y user_id se inyectan automáticamente
      wishlist = await this.prisma.wishlists.create({
        data: {},
      });
    }

    // Check if already in wishlist
    const existing = dto.product_variant_id
      ? await this.prisma.wishlist_items.findUnique({
          where: {
            wishlist_id_product_id_product_variant_id: {
              wishlist_id: wishlist.id,
              product_id: dto.product_id,
              product_variant_id: dto.product_variant_id,
            },
          },
        })
      : await this.prisma.wishlist_items.findFirst({
          where: {
            wishlist_id: wishlist.id,
            product_id: dto.product_id,
            product_variant_id: null,
          },
        });

    if (existing) {
      throw new ConflictException('Product already in wishlist');
    }

    await this.prisma.wishlist_items.create({
      data: {
        wishlist_id: wishlist.id,
        product_id: dto.product_id,
        product_variant_id: dto.product_variant_id,
      },
    });

    return this.getWishlist();
  }

  async removeItem(product_id: number) {
    // store_id y user_id se aplican automáticamente
    const wishlist = await this.prisma.wishlists.findFirst({});

    if (!wishlist) {
      throw new VendixHttpException(ErrorCodes.ECOM_WISHLIST_001);
    }

    const item = await this.prisma.wishlist_items.findFirst({
      where: {
        wishlist_id: wishlist.id,
        product_id,
      },
    });

    if (!item) {
      throw new VendixHttpException(ErrorCodes.ECOM_WISHLIST_002);
    }

    await this.prisma.wishlist_items.delete({
      where: { id: item.id },
    });

    return this.getWishlist();
  }

  async checkInWishlist(product_id: number) {
    // store_id y user_id se aplican automáticamente
    const wishlist = await this.prisma.wishlists.findFirst({});

    if (!wishlist) {
      return { in_wishlist: false };
    }

    const item = await this.prisma.wishlist_items.findFirst({
      where: {
        wishlist_id: wishlist.id,
        product_id,
      },
    });

    return { in_wishlist: !!item };
  }

  /** QUI-1363: con «Permitir sobreventa» el cliente no ve existencias. */
  private async hidesStock(): Promise<boolean> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) return false;
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id },
      select: { settings: true },
    });
    return (row?.settings as any)?.inventory?.allow_negative_stock === true;
  }

  private async mapWishlistToResponse(wishlist: any, hideStock = false) {
    // QUI-1090 r4 (P2-A): un servicio por hora vale tarifa × horas, igual que
    // en la ficha y en el cobro. Sin campos de servicio el factor es 1 y el
    // precio queda exactamente igual (regla F).
    const items = await Promise.all(wishlist.wishlist_items.map(async (item: any) => ({
      id: item.id,
      product_id: item.product_id,
      product_variant_id: item.product_variant_id,
      added_at: item.added_at,
      product: {
        id: item.product.id,
        name: item.product.name,
        slug: item.product.slug,
        base_price: item.product.base_price,
        final_price: applyServicePriceFactor(
          Number(item.product.base_price ?? 0),
          item.product,
          item.product_variant ?? null,
        ),
        sku: item.product.sku,
        stock_quantity: hideStock ? null : item.product.stock_quantity,
        // Se guarda la ruta de S3: sin firmar, la foto no carga.
        image_url:
          (await this.s3Service.signUrl(
            item.product.product_images?.[0]?.image_url,
          )) ?? null,
      },
      variant: item.product_variant
        ? {
            name: item.product_variant.name,
            sku: item.product_variant.sku,
            price_override: item.product_variant.price_override,
            final_price:
              item.product_variant.price_override != null
                ? applyServicePriceFactor(
                    Number(item.product_variant.price_override),
                    item.product,
                    item.product_variant,
                  )
                : null,
            attributes: item.product_variant.attributes,
          }
        : null,
    })));

    return {
      id: wishlist.id,
      item_count: items.length,
      items,
    };
  }
}
