import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsInt, IsPositive } from 'class-validator';

/** QUI-1458 — líneas recién agregadas que se quieren deshacer. */
export class UndoAddedItemsDto {
  @ApiProperty({ example: [501, 502], type: [Number] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsInt({ each: true })
  @IsPositive({ each: true })
  order_item_ids: number[];
}
