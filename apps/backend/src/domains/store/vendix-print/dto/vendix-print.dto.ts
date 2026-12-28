import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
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
  LOCAL_DOCUMENT_MAX_CHARS,
  LOCAL_PRINT_DOCUMENTS,
  LocalPrintDocument,
  PRINT_NOTICES,
  PrintNotice,
  ROUTE_FORMATS,
  isCertificate,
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
  @IsIn(ROUTE_FORMATS)
  format_type!: DirectPrintFormat;

  /** Estación (solo comandas). Sin estación ni caja es la regla general. */
  @IsOptional()
  @IsInt()
  @Min(1)
  kds_id?: number;

  /** Caja (ticket, factura POS y cierre de caja). */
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

/** Las medidas de un rollo. Las de un certificado se leen de su propia hoja. */
const IsRollDocument = () =>
  ValidateIf((dto: CreateLocalPrintJobDto) => !isCertificate(dto.document));

/** Un documento ya armado por la pantalla, con las medidas de su papel. */
export class CreateLocalPrintJobDto {
  @IsIn(LOCAL_PRINT_DOCUMENTS)
  document!: LocalPrintDocument;

  /** Qué se imprime dentro de ese tipo: solo identifica, no se busca. */
  @IsString()
  @MaxLength(60)
  @Matches(/^[\w:.-]+$/)
  document_id!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(LOCAL_DOCUMENT_MAX_CHARS)
  html!: string;

  @IsInt()
  @Min(1)
  @Max(10)
  copies!: number;

  @IsRollDocument()
  @IsNumber()
  @Min(40)
  @Max(120)
  width_mm!: number;

  @IsRollDocument()
  @IsNumber()
  @Min(30)
  @Max(120)
  printable_width_mm!: number;

  @IsRollDocument()
  @IsNumber()
  @Min(30)
  @Max(120)
  content_width_mm!: number;

  /** Uno por pulsación: un reenvío no la repite. */
  @IsUUID()
  request_id!: string;

  /** Orden de la que sale, para deducir la caja que la cobró. */
  @IsOptional()
  @IsInt()
  @Min(1)
  order_id?: number;
}

export class TakePrintJobDto {
  /** Uno por pulsación: con el mismo se vuelve a entregar la hoja, con otro no. */
  @IsUUID()
  request_id!: string;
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
