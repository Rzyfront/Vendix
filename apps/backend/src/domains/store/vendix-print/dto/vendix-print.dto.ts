import { applyDecorators } from '@nestjs/common';
import { IntersectionType } from '@nestjs/swagger';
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
  ALL_ROUTE_FORMATS,
  DIRECT_PRINT_FORMATS,
  DirectPrintFormat,
  LOCAL_DOCUMENT_MAX_CHARS,
  LOCAL_PRINT_DOCUMENTS,
  LocalPrintDocument,
  PRINT_NOTICES,
  PrintNotice,
  RouteFormat,
  isCertificate,
} from '../vendix-print.constants';
import { PrintJobResultDto, StartPrintJobDto } from './print-agent.dto';

/** Se puede no mandar, pero no mandar vacío (`null`). */
const IfSent = () => ValidateIf((_dto: object, value: unknown) => value !== undefined);

/** Áreas, cajas o personas. Vacía = de todas. */
const IsIdList = () =>
  applyDecorators(
    IfSent(),
    IsArray(),
    ArrayMaxSize(200),
    ArrayUnique(),
    IsInt({ each: true }),
    Min(1, { each: true }),
  );

export class UpdatePrintAgentDto {
  @IfSent()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name?: string;

  /** «Equipo de respaldo»: uno por tienda. */
  @IfSent()
  @IsBoolean()
  is_backup?: boolean;

  /** Con cuál imprime «Todo» en rollo y en hoja. `null` = la primera que sirva. */
  @IsOptional()
  @IsInt()
  @Min(1)
  roll_printer_id?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  sheet_printer_id?: number | null;

  @IsIdList()
  only_cash_register_ids?: number[];

  @IsIdList()
  only_kds_ids?: number[];

  @IsIdList()
  only_user_ids?: number[];
}

/** «Qué imprime aquí». */
export class PrintCoverageDto {
  @IsIn(['all', 'some', 'none'])
  mode!: 'all' | 'some' | 'none';

  /** Otro equipo ya imprime todo: este lo reemplaza, o sale en los dos. */
  @IsOptional()
  @IsIn(['replace', 'copy'])
  other_all?: 'replace' | 'copy';

  /** Lo que otros equipos ya tienen elegido: pasa a este, o se queda allá. */
  @IsOptional()
  @IsIn(['replace', 'keep'])
  other_rules?: 'replace' | 'keep';
}

/** Clave que guarda el navegador de ese equipo. */
export class BrowserAgentKeyDto {
  @IsUUID()
  device_key!: string;
}

export class BrowserAgentQueryDto {
  @IsOptional()
  @IsUUID()
  device_key?: string;
}

/** «Usar este equipo»: un computador con Vendix abierto en el navegador. */
export class RegisterBrowserAgentDto extends BrowserAgentKeyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;
}

export class StartBrowserPrintJobDto extends IntersectionType(BrowserAgentKeyDto, StartPrintJobDto) {}
export class BrowserPrintJobResultDto extends IntersectionType(
  BrowserAgentKeyDto,
  PrintJobResultDto,
) {}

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

/** Un documento en una impresora: para todos, o solo en un área o caja. */
export class ReleasePrintRouteDto {
  @IsIn(ALL_ROUTE_FORMATS)
  format_type!: RouteFormat;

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
}

/** Crea la regla de ese documento y destino, o cambia la que ya existe. */
export class SavePrintRouteDto extends ReleasePrintRouteDto {
  /** «Sacar copia en los dos»: se suma a las que ya lo imprimen. */
  @IsOptional()
  @IsBoolean()
  copy?: boolean;

  /** Impresora a la que reemplaza: las demás copias se quedan. */
  @IsOptional()
  @IsInt()
  @Min(1)
  replaces_printer_id?: number;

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

  /** Qué se está probando, para leerlo en la hoja: «Comandas», «Cuentas»… */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  label?: string;
}
