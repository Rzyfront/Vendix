import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/** Lo que envía la app Vendix Print. Contrato: `apps/print/SERVIDOR.md`. */
export class PairPrintAgentDto {
  @IsString()
  @MaxLength(20)
  code!: string;

  /** Lo genera la app al instalarse y no cambia. */
  @Matches(/^[A-Za-z0-9-]{16,64}$/)
  installation_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  app_version?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  os_version?: string;
}

export class PrintAgentHeartbeatDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  app_version?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  os_version?: string;
}

export class ReportedPrinterDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  key!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsIn(['windows', 'network', 'bluetooth', 'usb'])
  connection!: 'windows' | 'network' | 'bluetooth' | 'usb';

  @IsOptional()
  @IsInt()
  @Min(40)
  @Max(300)
  paper_width_mm?: number;

  /** false = el PC la conoce pero está apagada o sin conexión. */
  @IsOptional()
  @IsBoolean()
  is_available?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  status_message?: string;
}

export class SyncPrintersDto {
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ReportedPrinterDto)
  printers!: ReportedPrinterDto[];
}

export class ClaimPrintJobsDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10)
  limit?: number;
}

export class StartPrintJobDto {
  @IsUUID()
  claim_id!: string;
}

export class PrintJobResultDto {
  @IsUUID()
  claim_id!: string;

  /** `unknown`: la app se cerró a mitad y no sabe si alcanzó a salir. */
  @IsIn(['printed', 'failed', 'unknown'])
  result!: 'printed' | 'failed' | 'unknown';

  @IsOptional()
  @IsString()
  @MaxLength(40)
  error_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  error_message?: string;
}
