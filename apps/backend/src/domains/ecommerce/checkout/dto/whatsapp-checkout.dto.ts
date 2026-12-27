import {
  IsBoolean,
  IsOptional,
  IsString,
  IsArray,
  ValidateNested,
  IsInt,
  IsNumber,
  IsPositive,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { ItemNotes } from '@common/decorators/item-notes.decorator';
import {
  CheckoutShippingAddressDto,
  GuestCheckoutCustomerDto,
} from './checkout.dto';

class WhatsappCartItemDto {
  @IsInt()
  product_id: number;

  @IsOptional()
  @IsInt()
  product_variant_id?: number;

  @IsInt()
  @Min(1)
  quantity: number;

  @ApiPropertyOptional({
    description:
      'Presentacion de venta elegida por el comprador (price_tiers.kind=sale_unit). Mismo contrato que el checkout web: se autoriza en el servidor contra tienda y producto, exige el flag ecommerce.catalog.enable_sale_unit_selector, y quantity cuenta PAQUETES de esta presentacion.',
    example: 67,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  price_tier_id?: number;

  @ApiPropertyOptional({
    description: 'Nota libre del comprador para la linea (max 200).',
    nullable: true,
  })
  @ItemNotes()
  notes?: string | null;
}

export class WhatsappCheckoutDto {
  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => WhatsappCartItemDto)
  items?: WhatsappCartItemDto[];

  @IsOptional()
  @IsInt()
  @Min(1)
  shipping_method_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  shipping_rate_id?: number;

  /**
   * Envío que el comprador vio al confirmar. Solo sirve para comparar: si no es
   * el que se va a cobrar, se rechaza con `ECOM_CHECKOUT_003`. Nunca se cobra
   * este valor. Ausente = cliente anterior, sin comparación.
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  quoted_shipping_cost?: number;

  /**
   * Dirección guardada que eligió el comprador con sesión. Tiene prioridad
   * sobre `shipping_address`; sin ninguna de las dos se usa la principal.
   * Prohibida para invitados.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  shipping_address_id?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => CheckoutShippingAddressDto)
  shipping_address?: CheckoutShippingAddressDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => GuestCheckoutCustomerDto)
  guest_customer?: GuestCheckoutCustomerDto;

  /** QUI-1217 · «Permiso para comunicarnos contigo». Ausente = sin cambio. */
  @IsOptional()
  @IsBoolean()
  contact_consent?: boolean;

  /** QUI-1217 · «Publicidad inteligente a tu medida». Ausente = sin cambio. */
  @IsOptional()
  @IsBoolean()
  smart_ads_consent?: boolean;

  /**
   * Optional coupon code applied to the WhatsApp checkout. Backend validates
   * via CouponsService and persists `coupon_uses` + `discount_amount` on the
   * order. Invalid codes abort the checkout.
   */
  @IsOptional()
  @IsString()
  coupon_code?: string;
}
