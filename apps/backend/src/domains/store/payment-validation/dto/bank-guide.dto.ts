import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { SUPPORTED_BANKS } from '../payment-validation.types';

export const BANK_GUIDE_MAIL_PROVIDERS = ['gmail', 'outlook', 'other'] as const;
export type BankGuideMailProvider = (typeof BANK_GUIDE_MAIL_PROVIDERS)[number];
export const BANK_GUIDE_LAST_STEP = 7;

/** Avance del paso a paso «Conectar mi banco» (QUI-1447). Solo guía la pantalla. */
export class UpdateBankGuideDto {
  @IsOptional()
  @IsIn(SUPPORTED_BANKS.filter((bank) => bank.status === 'active').map((bank) => bank.key))
  bank?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(BANK_GUIDE_LAST_STEP)
  step?: number;

  @IsOptional()
  @IsIn(BANK_GUIDE_MAIL_PROVIDERS)
  mail_provider?: BankGuideMailProvider;

  /** La persona comprobó que el banco le envía los avisos a su correo. */
  @IsOptional()
  @IsBoolean()
  alerts_ready?: boolean;

  /** La persona terminó el reenvío en su correo. */
  @IsOptional()
  @IsBoolean()
  forwarding_confirmed?: boolean;

  /** Bancos aún no admitidos por los que la tienda pidió aviso. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  requested_banks?: string[];
}
