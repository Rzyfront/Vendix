import { IsBoolean, IsOptional } from 'class-validator';

/**
 * «Volver a analizar» cobra de nuevo del saldo de IA: exige `confirm: true`.
 * La ausencia o `false` se rechaza en el servicio con PAYVAL_AI_CONFIRM_REQUIRED
 * (400), no con un error genérico de validación.
 */
export class ReanalyzePaymentDto {
  @IsOptional()
  @IsBoolean()
  confirm?: boolean;
}
