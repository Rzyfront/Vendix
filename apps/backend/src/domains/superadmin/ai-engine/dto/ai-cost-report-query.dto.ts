import { IsDateString, IsOptional } from 'class-validator';

/**
 * `GET superadmin/ai-engine/cost-report` (T5, R21, R27). Without dates the
 * report covers the last 30 days; the service clamps wider ranges.
 */
export class AICostReportQueryDto {
  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;
}
