import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsInt, Min } from 'class-validator';

/**
 * QUI-1301 — reclamo de la impresión automática de comandas tras enviar a
 * cocina (cocina híbrida, disparador «Al enviar a cocina»).
 */
export class ClaimKitchenTicketPrintDto {
  @ApiProperty({
    type: [Number],
    example: [101, 102],
    description:
      'Kitchen tickets just fired. The response lists the ones this caller must print (each ticket prints by itself at most once).',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  ticket_ids!: number[];
}
