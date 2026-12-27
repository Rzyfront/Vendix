import {
  ArrayMaxSize,
  ArrayUnique,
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
  ValidateIf,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { print_job_status_enum } from '@prisma/client';
import {
  DIRECT_PRINT_FORMATS,
  DirectPrintFormat,
  PRINT_NOTICES,
  PrintNotice,
} from '../vendix-print.constants';

export class UpdatePrintAgentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;
}

export class UpdatePrintPrinterDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(40)
  @Max(300)
  paper_width_mm?: number;

  /** Resolución del cabezal. `null` vuelve a «Automática». */
  @IsOptional()
  @IsIn([180, 203])
  dpi?: number | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

/** Crea la regla de ese documento y destino, o cambia la que ya existe. */
export class SavePrintRouteDto {
  @IsIn(DIRECT_PRINT_FORMATS)
  format_type!: DirectPrintFormat;

  /** Estación (solo comandas). Sin estación ni caja es la regla general. */
  @IsOptional()
  @IsInt()
  @Min(1)
  kds_id?: number;

  /** Caja (solo ticket y factura POS). */
  @IsOptional()
  @IsInt()
  @Min(1)
  cash_register_id?: number;

  @IsInt()
  @Min(1)
  printer_id!: number;

  /** Ausente = las copias de la plantilla del documento. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  copies?: number;
}

export class CreatePrintJobDto {
  @IsIn(DIRECT_PRINT_FORMATS)
  format_type!: DirectPrintFormat;

  /** El mismo id que recibe `print-formats/render` (también el de corrección). */
  @Transform(({ value }) => (typeof value === 'number' ? String(value) : value))
  @IsString()
  @MaxLength(120)
  @Matches(/^[1-9]\d*(:[a-z0-9:]+)?$/)
  document_id!: string;

  /**
   * `auto`: lo dispara el sistema; el mismo documento entra una sola vez aunque
   * lo pidan varias pantallas. `manual`: alguien tocó «Imprimir».
   */
  @IsIn(['auto', 'manual'])
  trigger!: 'auto' | 'manual';

  /**
   * Identifica la pulsación de «Imprimir» para que un reenvío no la repita.
   * En `auto` es opcional y distingue dos salidas legítimas del mismo documento.
   */
  @ValidateIf((dto: CreatePrintJobDto) => dto.trigger === 'manual' || dto.request_id !== undefined)
  @IsUUID()
  request_id?: string;

  /** Caja que cobra. Sin ella se deduce del cobro o de la caja abierta. */
  @IsOptional()
  @IsInt()
  @Min(1)
  cash_register_id?: number;

  /** Rótulos que el navegador pondría en este tiquete. Se ignoran en lo demás. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2)
  @ArrayUnique()
  @IsIn(PRINT_NOTICES, { each: true })
  notices?: PrintNotice[];
}

export class RetryPrintJobDto {
  /** «Usar otra impresora». Ausente = la misma. */
  @IsOptional()
  @IsInt()
  @Min(1)
  printer_id?: number;
}

export class ListPrintJobsQueryDto {
  /** Uno o varios estados separados por coma. */
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.split(',').filter(Boolean) : value,
  )
  @IsArray()
  @IsIn(Object.values(print_job_status_enum), { each: true })
  status?: print_job_status_enum[];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class PrintTestDto {
  /** Uno por pulsación de «Imprimir prueba». */
  @IsUUID()
  request_id!: string;
}
