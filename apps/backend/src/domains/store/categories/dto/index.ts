import {
  IsString,
  IsOptional,
  IsInt,
  IsNotEmpty,
  MinLength,
  MaxLength,
  Min,
  Max,
  IsEnum,
  IsBoolean,
  IsIn,
  IsArray,
  ArrayNotEmpty,
  ArrayMaxSize,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { PartialType } from '@nestjs/mapped-types';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

// Enums - matching the Prisma schema
export enum CategoryState {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
}

// Create Category DTO - matching Prisma schema fields
export class CreateCategoryDto {
  @ApiProperty({ example: 'Ropa', description: 'Nombre de la categoría' })
  @IsString()
  @IsNotEmpty({ message: 'El nombre no puede estar vacío' })
  @MinLength(2, { message: 'El nombre debe tener al menos 2 caracteres' })
  @MaxLength(255)
  name: string;

  @ApiPropertyOptional({
    example: 'ropa',
    description: 'Slug de la categoría (opcional)',
  })
  @IsString()
  @IsOptional()
  @MaxLength(255)
  slug?: string;

  @ApiPropertyOptional({
    example: 'Categoría de ropa para adultos',
    description: 'Descripción de la categoría (opcional)',
  })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({
    example: 'https://ejemplo.com/categoria.jpg',
    description: 'URL de la imagen (opcional)',
  })
  @IsString()
  @IsOptional()
  image_url?: string;

  @ApiPropertyOptional({
    example: '413510',
    description:
      'Cuenta contable de ingreso propia de la categoría (subcuenta clase 4). Vacía o null: el ingreso usa el mapeo por defecto. Un producto o variante con cuenta propia manda sobre la categoría.',
    nullable: true,
  })
  @IsString()
  @IsOptional()
  @MaxLength(20)
  account_code?: string | null;

  // store_id se infiere automáticamente del contexto del token
  // @IsInt()
  // @IsOptional()
  // @Min(1)
  // store_id?: number;

  @ApiPropertyOptional({
    example: CategoryState.ACTIVE,
    enum: CategoryState,
    description: 'Estado de la categoría (opcional)',
  })
  @IsEnum(CategoryState)
  @IsOptional()
  state?: CategoryState = CategoryState.ACTIVE;

  @ApiPropertyOptional({
    example: false,
    description: 'Indica si la categoría se destaca en la tienda online',
  })
  @IsBoolean()
  @IsOptional()
  is_featured?: boolean;
}

// Update Category DTO
export class UpdateCategoryDto extends PartialType(CreateCategoryDto) {}

// Category Query DTO - simplified to match schema
export class CategoryQueryDto {
  @ApiPropertyOptional({ example: 1, description: 'Página (opcional)' })
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({
    example: 10,
    description: 'Límite de resultados por página (opcional)',
  })
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  limit?: number = 10;

  @ApiPropertyOptional({
    example: 'camisa',
    description: 'Búsqueda por nombre (opcional)',
  })
  @IsOptional()
  @IsString()
  search?: string;

  // store_id eliminado - ahora usa scoping automático de PrismaService
  // Los usuarios solo pueden ver categorías de su store actual

  @ApiPropertyOptional({
    example: CategoryState.ACTIVE,
    enum: CategoryState,
    description: 'Estado de la categoría (opcional)',
  })
  @IsOptional()
  @IsEnum(CategoryState)
  state?: CategoryState;

  @ApiPropertyOptional({
    example: true,
    description: 'Filtra categorías destacadas o no destacadas',
  })
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_featured?: boolean;

  @ApiPropertyOptional({
    example: 'name',
    description: 'Campo de ordenamiento (opcional)',
  })
  @IsOptional()
  @IsString()
  sort_by?: string = 'name';

  @ApiPropertyOptional({
    example: 'asc',
    description: 'Orden (asc o desc) (opcional)',
  })
  @IsOptional()
  @IsString()
  sort_order?: 'asc' | 'desc' = 'asc';
}

// Assign Product to Category DTO
export class AssignProductToCategoryDto {
  @ApiProperty({ example: 10, description: 'ID del producto' })
  @IsInt()
  @Min(1)
  product_id: number;
}

// Category Response DTO - matching schema fields
export class CategoryResponseDto {
  @ApiProperty({ example: 1, description: 'ID de la categoría' })
  id: number;

  @ApiProperty({ example: 'Ropa', description: 'Nombre de la categoría' })
  name: string;

  @ApiProperty({ example: 'ropa', description: 'Slug de la categoría' })
  slug: string;

  @ApiPropertyOptional({
    example: 'Categoría de ropa',
    description: 'Descripción de la categoría (opcional)',
  })
  description?: string;

  @ApiPropertyOptional({
    example: 'https://ejemplo.com/categoria.jpg',
    description: 'URL de la imagen (opcional)',
  })
  image_url?: string;

  @ApiPropertyOptional({
    example: 1,
    description: 'ID de la tienda (opcional)',
  })
  store_id?: number;

  @ApiProperty({
    example: CategoryState.ACTIVE,
    enum: CategoryState,
    description: 'Estado de la categoría',
  })
  state: CategoryState;

  @ApiProperty({
    example: false,
    description: 'Indica si se destaca en la tienda online',
  })
  is_featured: boolean;
}

/** Tope de ids por request en la asignación masiva (vendix-bulk-operations). */
export const MAX_ASSIGN_PRODUCT_IDS = 100;

// Asignación en bloque de productos (máx. 100 por solicitud)
export class AssignProductsDto {
  @ApiProperty({
    example: 'add',
    enum: ['add', 'remove'],
    description: 'Acción a aplicar: agregar o quitar los productos',
  })
  @IsIn(['add', 'remove'])
  action: 'add' | 'remove';

  @ApiProperty({
    example: [1, 2, 3],
    description: 'IDs de los productos (máximo 100)',
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_ASSIGN_PRODUCT_IDS)
  @IsInt({ each: true })
  @Min(1, { each: true })
  product_ids: number[];
}

export interface AssignCategoryProductsResult {
  added: number;
  removed: number;
  unchanged: number;
}

export interface CategoryAssignPreviewResult {
  already_in_category: number;
  to_add: number;
}

export interface CategoryProductIdsResult {
  product_ids: number[];
  total: number;
}

/**
 * QUI-1315 — Categorías principales para los filtros rápidos de la lista de
 * productos. Pocas por diseño: la fila es compacta.
 */
export const TOP_SELLING_CATEGORIES_DEFAULT_LIMIT = 8;
export const TOP_SELLING_CATEGORIES_MAX_LIMIT = 20;

export class TopSellingCategoriesQueryDto {
  @ApiPropertyOptional({
    example: TOP_SELLING_CATEGORIES_DEFAULT_LIMIT,
    description: `Cuántas categorías devolver (1 a ${TOP_SELLING_CATEGORIES_MAX_LIMIT})`,
  })
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  @Max(TOP_SELLING_CATEGORIES_MAX_LIMIT)
  limit?: number = TOP_SELLING_CATEGORIES_DEFAULT_LIMIT;
}

/** Una categoría principal: sin montos, solo lo que el filtro necesita. */
export interface TopSellingCategory {
  id: number;
  name: string;
  product_count: number;
}
