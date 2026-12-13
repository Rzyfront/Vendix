import { Injectable, PipeTransform } from '@nestjs/common';
import { print_format_type_enum } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { PRINT_FORMAT_TYPES } from '../enums/print-format.enum';

const KNOWN_FORMAT_TYPES: ReadonlySet<string> = new Set(PRINT_FORMAT_TYPES);

/**
 * QUI-1199 (E-P13): valida `:formatType` contra el catálogo de formatos antes
 * de llegar a Prisma. Sin esto un valor desconocido llegaba como enum inválido
 * a la consulta y respondía 500. Responde 404 `PRINT_FORMAT_NOT_FOUND_001`.
 * `undefined` pasa intacto para filtros opcionales por query.
 */
@Injectable()
export class ParsePrintFormatTypePipe
  implements PipeTransform<string | undefined, print_format_type_enum | undefined>
{
  transform(value: string | undefined): print_format_type_enum | undefined {
    if (value === undefined || value === '') return undefined;
    if (!KNOWN_FORMAT_TYPES.has(value)) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_FORMAT_NOT_FOUND_001,
        `El formato de impresión «${value}» no existe.`,
      );
    }
    return value as print_format_type_enum;
  }
}
