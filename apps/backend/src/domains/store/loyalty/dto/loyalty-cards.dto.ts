import { IsInt, IsOptional, Min } from 'class-validator';

export class ConfirmLoyaltyCardDto {
  /** De quién es, cuando varios clientes tienen ese celular. */
  @IsOptional()
  @IsInt()
  @Min(1)
  customer_id?: number;
}
