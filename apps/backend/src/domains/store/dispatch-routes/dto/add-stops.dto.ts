import {
  IsInt,
  IsOptional,
  IsArray,
  ValidateNested,
  ArrayMinSize,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { RouteSerialsDto } from './route-serials.dto';

export class AddStopItemDto {
  @IsInt()
  @Min(1)
  dispatch_note_id: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  stop_sequence?: number;
}

export class AddStopsDto extends RouteSerialsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => AddStopItemDto)
  stops: AddStopItemDto[];
}
