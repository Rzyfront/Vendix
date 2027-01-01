import { IsInt, IsOptional, IsPositive, IsString, Matches, MaxLength } from 'class-validator';

/** El cobro cuyo ticket va a imprimir este equipo. */
export class ClaimSaleTicketDto {
  /** Los pagos que saldaron la orden o la cuenta: con un cobro nuevo sale otro ticket. */
  @IsString()
  @MaxLength(4000)
  @Matches(/^[\d,.|]+$/)
  payments: string;

  /** Cuenta de una orden dividida: cada una tiene su ticket. */
  @IsOptional()
  @IsInt()
  @IsPositive()
  account_id?: number;
}
