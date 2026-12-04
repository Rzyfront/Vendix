import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/** Celda de la vista previa: concepto, tercero (NIT) y columna (RF3.1). */
export class ExogenousPreviewCellQueryDto {
  @IsString()
  @MaxLength(10)
  concept_code!: string;

  /** Dígitos, o letras y dígitos en los documentos que las admiten (pasaporte). */
  @Matches(/^[A-Za-z0-9]{1,20}$/, {
    message: 'El número de identificación del tercero debe tener solo letras y dígitos.',
  })
  nit!: string;

  @IsString()
  @MaxLength(40)
  column_code!: string;

  /** Solo la ruta de organización: tienda cuya entidad fiscal se calcula. */
  @IsOptional()
  @Matches(/^\d+$/)
  store_id?: string;
}
