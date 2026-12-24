import { IsNumber } from 'class-validator';

/** QUI-1330: saldos escritos del extracto, corregidos en una abierta. */
export class UpdateStatementBalancesDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  opening_balance: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  statement_balance: number;
}
