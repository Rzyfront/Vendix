import { Transform } from 'class-transformer';
import { IsBoolean, IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, Min } from 'class-validator';

const Trimmed = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value,
  );

export class ConfirmLoyaltyCardDto {
  /** De quién es, cuando varios clientes tienen ese celular. */
  @IsOptional()
  @IsInt()
  @Min(1)
  customer_id?: number;
}

export class ScanLoyaltyCardDto {
  /** Lo que leyó la pistola o la cámara. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  code!: string;
}

export class CreateLoyaltyCardDto {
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

  /** El valor tal como llegó: la conversión implícita volvería `true` a "false". */
  @Transform(({ obj }: { obj: Record<string, unknown> }) => obj.marketing_opt_in)
  @IsBoolean()
  marketing_opt_in!: boolean;

  /** Las condiciones que se le leyeron al cliente. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  terms_version!: string;

  /** El cliente que ya está en la venta. */
  @IsOptional()
  @IsInt()
  @Min(1)
  customer_id?: number;
}
