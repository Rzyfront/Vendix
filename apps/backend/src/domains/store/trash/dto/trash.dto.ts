import { Transform, Type } from 'class-transformer';
import { Equals, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { TRASH_TYPES, type TrashType } from '../trash-types';

/** What the person types to confirm; the server checks it too. */
export const TRASH_CONFIRMATION = 'ELIMINAR';

export class TrashQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  page = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit = 20;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;

  @IsOptional()
  @IsIn(TRASH_TYPES)
  type?: TrashType;
}

export class DeleteTrashItemDto {
  @Equals(TRASH_CONFIRMATION, { message: `Escribe ${TRASH_CONFIRMATION} para confirmar.` })
  confirmation!: string;
}

export class EmptyTrashDto extends DeleteTrashItemDto {
  /** `next` of the previous answer: emptying continues where it stopped. */
  @IsOptional()
  @IsString()
  @Matches(/^[a-z_]{1,40}:\d{1,10}$/)
  cursor?: string;
}
