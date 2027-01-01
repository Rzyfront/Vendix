import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsInt, IsOptional, IsUUID, Matches, Max, Min, ValidateBy, ValidateIf } from 'class-validator';
import { RECONCILIATION_LINE_RE, isCountLine, isMoneyLine } from '../reconciliation.types';

const LINE_MESSAGE = 'El total no es uno de los del informe.';
const MONEY_RE = /^-?\d{1,15}(\.\d{1,2})?$/;
/** «12,375 kg»: units have more decimals than money and are never negative. */
const UNITS_RE = /^\d{1,15}(\.\d{1,6})?$/;
/** Products and customers are whole non-negative counts. */
const COUNT_RE = /^\d{1,15}$/;
export const RECONCILIATION_MAX_IMPORTS = 200;

/** Never accepts a `store_id`: the store always comes from the request context. */
export class QueryMissingRowsDto {
  @ApiProperty({ example: 'receivables', description: 'Línea del informe (`lines[].key`)' })
  @Matches(RECONCILIATION_LINE_RE, { message: LINE_MESSAGE })
  line: string;

  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  page?: number = 1;

  @ApiPropertyOptional({ default: 50, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number = 50;
}

export class SaveSourceTotalDto {
  @ApiProperty({ example: 'receivables' })
  @Matches(RECONCILIATION_LINE_RE, { message: LINE_MESSAGE })
  line: string;

  @ApiProperty({ example: '12400000.00', nullable: true, description: 'Total del sistema anterior; `null` lo quita' })
  @ValidateIf((dto: SaveSourceTotalDto) => dto.amount !== null)
  @ValidateBy({
    name: 'sourceTotal',
    validator: {
      validate: (value: unknown, args) => {
        if (typeof value !== 'string') return false;
        const line = String((args?.object as SaveSourceTotalDto).line);
        if (isMoneyLine(line)) return MONEY_RE.test(value);
        if (isCountLine(line)) return COUNT_RE.test(value);
        return UNITS_RE.test(value);
      },
      defaultMessage: (args) => {
        const line = String((args?.object as SaveSourceTotalDto).line);
        if (isMoneyLine(line)) return 'Escribe solo el número, con máximo dos decimales.';
        if (isCountLine(line)) return 'Escribe solo un número entero mayor o igual a cero.';
        return 'Escribe solo el número, mayor o igual a cero y con máximo seis decimales.';
      },
    },
  })
  amount: string | null;
}

export class SaveMigrationImportsDto {
  @ApiProperty({ type: [String], description: 'Las otras importaciones de la misma migración' })
  @IsArray()
  @ArrayMaxSize(RECONCILIATION_MAX_IMPORTS)
  @ArrayUnique()
  @IsUUID(undefined, { each: true, message: 'Una de las importaciones no es válida.' })
  public_ids: string[];
}
