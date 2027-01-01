import { OmitType } from '@nestjs/mapped-types';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { MCP_CONSENT_VERSION, MCP_EXPIRY_DAYS } from '../mcp.constants';

/** El valor tal como llegó: la conversión implícita volvería `true` a "false". */
const Raw = (key: string) =>
  Transform(({ obj }: { obj: Record<string, unknown> }) => obj[key]);

export class CreateMcpConnectionDto {
  @IsString()
  @MaxLength(120)
  @Matches(/\S/, { message: 'Escribe un nombre para la conexión.' })
  name!: string;

  /** Muestra contacto, documento y salarios. */
  @Raw('personal_data')
  @IsBoolean()
  personal_data!: boolean;

  /** Propone cambios que la persona aprueba en Vendix. Sin marcar, solo consulta. */
  @Raw('can_propose')
  @IsOptional()
  @IsBoolean()
  can_propose?: boolean;

  @IsInt()
  @IsIn(MCP_EXPIRY_DAYS)
  expires_in_days!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  password!: string;

  /** Versión del texto que la persona aceptó en pantalla. */
  @IsIn([MCP_CONSENT_VERSION], {
    message: 'Acepta el texto vigente para conectar la inteligencia artificial.',
  })
  consent_version!: string;
}

/** «Solo consultar» o «Consultar y proponer cambios», sin conectar de nuevo. */
export class UpdateMcpConnectionModeDto {
  @Raw('can_propose')
  @IsBoolean()
  can_propose!: boolean;

  /** Solo para permitir más: quitar el permiso no la pide. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  password?: string;
}

/** Lo que la persona decide cuando una IA le pide conectarse. */
export class ApproveMcpAuthorizationDto extends OmitType(
  CreateMcpConnectionDto,
  ['name'] as const,
) {
  @IsInt()
  @Min(1)
  store_id!: number;
}

export class UpdateMcpSettingsDto {
  @Raw('enabled')
  @IsBoolean()
  enabled!: boolean;
}

export class UpdateMcpStoreBlockDto {
  @Raw('blocked')
  @IsBoolean()
  blocked!: boolean;
}

export class McpActivityQueryDto {
  @IsInt()
  @Min(1)
  page: number = 1;

  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}

export class McpStoresQueryDto extends McpActivityQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
