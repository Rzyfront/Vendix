import { IsOptional, IsString, MaxLength } from 'class-validator';

/** QUI-1125 · DT-88: optional accountant note kept in the regularization trail. */
export class RegularizePayrollWithholdingsDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
