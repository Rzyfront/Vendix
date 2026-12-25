import { IsString, MinLength } from 'class-validator';

/** C1 (Parte C) — motivo obligatorio (mín. 20 caracteres) para reabrir un mes. */
export class ReopenFiscalPeriodDto {
  @IsString()
  @MinLength(20)
  reason!: string;
}
