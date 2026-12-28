import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
  IsIn,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';

export type FiscalScopeValue = 'STORE' | 'ORGANIZATION';

export class ChangeFiscalScopeDto {
  @ApiProperty({
    enum: ['STORE', 'ORGANIZATION'],
    description: 'Target fiscal_scope to migrate the organization to.',
  })
  @IsIn(['STORE', 'ORGANIZATION'] as any, {
    message: 'target_scope must be STORE or ORGANIZATION',
  })
  target_scope!: FiscalScopeValue;

  @ApiPropertyOptional({
    description:
      'Optional free-text justification recorded in fiscal_scope_audit_log. ' +
      'Required when force=true.',
    maxLength: 500,
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @ValidateIf((o: ChangeFiscalScopeDto) => o.force === true)
  @IsNotEmpty({
    message: 'Reason is required when force=true (min 10 characters).',
  })
  @MinLength(10, {
    message: 'Reason must be at least 10 characters when force=true.',
  })
  reason?: string;

  @ApiPropertyOptional({
    description:
      'Force-apply a fiscal DOWN migration when blockers exist. Invalid scope combinations cannot be forced.',
    type: Boolean,
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;

  @ApiPropertyOptional({
    description:
      'Store whose DIAN setup becomes the organization setup, when several stores are enabled with the same NIT.',
  })
  @IsOptional()
  @IsInt({ message: 'Elige una tienda de la lista.' })
  principal_store_id?: number;

  @ApiPropertyOptional({
    description:
      'NIT confirmed by the person when the organization and the enabled store do not match.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{5,15}$/, { message: 'El NIT va sin puntos ni dígito de verificación.' })
  nit?: string;
}

/** Programar el paso a la organización para el primer día del mes siguiente. */
export class ScheduleFiscalScopeDto extends PickType(ChangeFiscalScopeDto, [
  'principal_store_id',
  'nit',
] as const) {
  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
