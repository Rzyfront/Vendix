import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, IsUrl, MaxLength, Min, ValidateNested } from 'class-validator';
import { AddiCustomerDto } from '../../checkout/dto/addi-checkout.dto';

/** Multipart text fields of `POST :token/transfer` (the file travels as `file`). */
export class SubmitTransferDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  method_id?: number;
}

export class StartWompiDto {
  /** Where Wompi sends the customer after paying (the payment page itself). */
  @IsOptional()
  @IsUrl({ require_tld: false, protocols: ['http', 'https'] })
  @MaxLength(500)
  return_url?: string;
}

export class StartAddiDto {
  /** Where Addi sends the customer back (the payment page itself). */
  @IsUrl({ require_tld: false, protocols: ['http', 'https'] })
  @MaxLength(500)
  return_url!: string;

  @ValidateNested()
  @Type(() => AddiCustomerDto)
  @IsNotEmpty()
  customer!: AddiCustomerDto;
}
