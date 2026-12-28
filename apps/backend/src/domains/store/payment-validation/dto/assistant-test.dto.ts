import { IsISO8601, IsOptional } from 'class-validator';
import { NoticeSourceQueryDto } from './notice-sources.dto';

/**
 * «Probar»: start of the test as returned by the first poll (ISO 8601). The
 * first poll omits it; the service limits it to the last 24 hours.
 */
export class AssistantTestQueryDto extends NoticeSourceQueryDto {
  @IsOptional()
  @IsISO8601()
  since?: string;
}
