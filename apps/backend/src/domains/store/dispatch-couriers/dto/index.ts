import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsString, MaxLength, Min } from 'class-validator';

export class DispatchCourierNameDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Escribe el nombre' })
  @MaxLength(255)
  name: string;
}

export class MergeDispatchCourierDto {
  /** Nombre que queda. El de la ruta se borra y le suma sus despachos. */
  @IsInt()
  @Min(1)
  into_id: number;
}
