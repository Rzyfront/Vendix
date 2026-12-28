import { Transform, Type } from 'class-transformer';
import {
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const trimmed = () =>
  Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value));
const digits = () =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/\D/g, '') : value,
  );

/** Who asks Addi for the credit; Addi only takes Colombian citizens with a cellphone. */
export class AddiCustomerDto {
  @digits()
  @Matches(/^\d{5,10}$/, { message: 'Escribe un número de cédula válido' })
  document_number!: string;

  @trimmed()
  @IsString()
  @IsNotEmpty({ message: 'Escribe tus nombres' })
  @MaxLength(100)
  first_name!: string;

  @trimmed()
  @IsString()
  @IsNotEmpty({ message: 'Escribe tus apellidos' })
  @MaxLength(100)
  last_name!: string;

  @trimmed()
  @IsEmail({}, { message: 'Escribe un correo válido' })
  @MaxLength(150)
  email!: string;

  @digits()
  @Matches(/^(57)?3\d{9}$/, { message: 'Escribe un celular colombiano de 10 dígitos' })
  phone!: string;

  @trimmed()
  @IsString()
  @IsNotEmpty({ message: 'Escribe tu dirección' })
  @MaxLength(200)
  address!: string;

  @trimmed()
  @IsString()
  @IsNotEmpty({ message: 'Escribe tu ciudad' })
  @MaxLength(100)
  city!: string;
}

/** The order; a guest proves to be its buyer with the token, which is enough to find it. */
export class AddiOrderDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  order_id?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  public_order_token?: string;
}

export class StartAddiOrderDto extends AddiOrderDto {
  /** Page of the store Addi sends the customer back to. */
  @IsUrl({ require_tld: false, protocols: ['http', 'https'] })
  @MaxLength(500)
  redirect_url!: string;

  @ValidateNested()
  @Type(() => AddiCustomerDto)
  @IsNotEmpty()
  customer!: AddiCustomerDto;
}
