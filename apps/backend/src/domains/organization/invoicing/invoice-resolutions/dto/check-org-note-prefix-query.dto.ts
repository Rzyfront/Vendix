import { Type } from 'class-transformer';
import { IsInt, IsOptional } from 'class-validator';
import { CheckNotePrefixQueryDto } from '../../../../store/invoicing/resolutions/dto/check-note-prefix-query.dto';

export class CheckOrgNotePrefixQueryDto extends CheckNotePrefixQueryDto {
  /** Tienda elegida en el formulario. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  store_id?: number;
}
