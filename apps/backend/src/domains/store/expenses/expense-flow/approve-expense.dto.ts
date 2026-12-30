import { IsOptional, Matches } from 'class-validator';

export class ApproveExpenseDto {
  /**
   * Corte de los saldos iniciales (AAAA-MM-DD) que la persona vio y confirmó:
   * el gasto es anterior y no está incluido en ellos. Con otro corte vigente
   * se vuelve a preguntar.
   */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'El corte confirmado debe ser una fecha (AAAA-MM-DD).',
  })
  opening_cutoff?: string;
}
