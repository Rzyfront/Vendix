import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/**
 * Body of `POST superadmin/.../sales-invoices/:id/events` (QUI-1188).
 *
 * Only the shape is validated here: any 3-digit code passes so the service can
 * answer the business error DIAN_EVENT_007 ("Vendix only registers 034") with
 * its explanation. `description` ends up in the signed XML, hence the limit.
 */
export class RegisterPlatformDianEventDto {
  @ApiProperty({ example: '034', description: 'Código del evento RADIAN (solo 034 procede).' })
  @IsString()
  @Matches(/^\d{3}$/, { message: 'event_code debe ser un código de 3 dígitos' })
  event_code!: string;

  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}
