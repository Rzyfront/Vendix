import { ApiPropertyOptional } from '@nestjs/swagger';
import { OrderNotes } from '../../item-changes/dto/order-item-changes.dto';

/** Body de `PATCH /store/orders/:orderId/flow/notes` (QUI-1512). */
export class UpdateOrderNotesDto {
  @ApiPropertyOptional({
    description: 'Nota general de la orden (max 500). null o vacío la borra.',
    nullable: true,
  })
  @OrderNotes()
  notes?: string | null;
}
