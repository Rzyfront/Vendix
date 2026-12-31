import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Short code of the plant: upper case, `''` clears it (stored as NULL). */
const plantCode = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() || null : value;

/** QUI-1013 — a production plant: name, input/output locations, optional manager. */
export class CreateManufacturingPlantDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'El nombre de la planta es obligatorio' })
  @MaxLength(100)
  name!: string;

  /** QUI-1532 — short code, unique in the store (like a KDS station). `null`: none. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(plantCode)
  @IsString()
  @MaxLength(20)
  code?: string | null;

  /** Location the plant consumes its inputs from. */
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  input_location_id!: number;

  /** Location the plant puts its finished goods into. */
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  output_location_id!: number;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  manager_user_id?: number | null;

  /**
   * QUI-1013 fase 2 — people who may see and work this plant. Omitted: the
   * assignments are not touched. `[]`: nobody is assigned (whoever has no
   * plant assigned sees every plant, as before).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @IsPositive({ each: true })
  user_ids?: number[];

  /**
   * QUI-1532 — products (with their formula) this plant makes; the complete
   * set. A product of another plant moves to this one. Omitted: not touched.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2000)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @IsPositive({ each: true })
  product_ids?: number[];
}

export class UpdateManufacturingPlantDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'El nombre de la planta es obligatorio' })
  @MaxLength(100)
  name?: string;

  /** QUI-1532 — short code, unique in the store (like a KDS station). `null`: none. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Transform(plantCode)
  @IsString()
  @MaxLength(20)
  code?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  input_location_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  output_location_id?: number;

  /** `null` removes the manager. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Type(() => Number)
  @IsInt()
  @IsPositive()
  manager_user_id?: number | null;

  /** `false` deactivates the plant (blocked while it has open orders). */
  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) =>
    typeof value === 'string' ? value === 'true' : value,
  )
  is_active?: boolean;

  /**
   * QUI-1013 fase 2 — people who may see and work this plant. Omitted: the
   * assignments are not touched. `[]`: nobody is assigned (whoever has no
   * plant assigned sees every plant, as before).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @IsPositive({ each: true })
  user_ids?: number[];

  /**
   * QUI-1532 — products (with their formula) this plant makes; the complete
   * set. A product of another plant moves to this one. Omitted: not touched.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2000)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @IsPositive({ each: true })
  product_ids?: number[];
}

export class ManufacturingPlantQueryDto {
  /** Include deactivated plants (settings screen). Default: only active ones. */
  @IsOptional()
  @IsBoolean()
  @QueryBoolean()
  include_inactive?: boolean;
}

export class ManufacturingPlantManagersQueryDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}
