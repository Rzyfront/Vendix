import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

/** QUI-1478: compare the search index, and complete it only if asked to. */
export class ReconcileSearchIndexDto {
  @ApiPropertyOptional({
    description:
      'true (default): only counts what is missing. false: queues it, within the daily cap.',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  check_only?: boolean;
}
