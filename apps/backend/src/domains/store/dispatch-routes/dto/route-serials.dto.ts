import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, ValidateNested } from 'class-validator';
import { ConfirmDispatchNoteItemSerialsDto } from '../../dispatch-notes/dto/confirm-dispatch-note.dto';

/** Serials of the route lines that need them, as in the remisión confirm. */
export class RouteSerialsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => ConfirmDispatchNoteItemSerialsDto)
  item_serials?: ConfirmDispatchNoteItemSerialsDto[];
}
