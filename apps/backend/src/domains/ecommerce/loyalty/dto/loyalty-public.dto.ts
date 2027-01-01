import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNotEmpty, IsOptional, IsPositive, IsString, Max, MaxLength } from 'class-validator';

/** El valor tal como llegó: la conversión implícita volvería `true` a "false". */
const Raw = (key: string) =>
  Transform(({ obj }: { obj: Record<string, unknown> }) => obj[key]);

const Trimmed = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value,
  );

export const PUBLIC_CARD_SOURCES = ['store_qr', 'table_qr', 'own_qr', 'checkout'] as const;

/** Un pedido: por su enlace, o por su número si es de quien entró con su cuenta. */
export class OrderOfferDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  order_token?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  @Max(2_147_483_647)
  order_id?: number;
}

export class EnrollLoyaltyDto extends OrderOfferDto {
  @Trimmed()
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  first_name!: string;

  @Trimmed()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  last_name?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(25)
  phone!: string;

  /** «Quiero recibir promociones»: sale sin marcar y no hace falta para activarla. */
  @Raw('marketing_opt_in')
  @IsBoolean()
  marketing_opt_in!: boolean;

  /** Las condiciones que la persona leyó. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  terms_version!: string;

  @IsIn(PUBLIC_CARD_SOURCES)
  source!: (typeof PUBLIC_CARD_SOURCES)[number];

  /** El QR de la mesa en la que está. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  table_token?: string;
}

export class LoyaltyPreferencesDto {
  @Raw('promotions')
  @IsOptional()
  @IsBoolean()
  promotions?: boolean;

  @Raw('notices')
  @IsOptional()
  @IsBoolean()
  notices?: boolean;
}
