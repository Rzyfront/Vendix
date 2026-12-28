import { PartialType } from '@nestjs/swagger';
import { PayExpenseDto } from '../../../expenses/dto/pay-expense.dto';

/**
 * QUI-1399 — caja, banco u otro medio de donde sale (o a donde vuelve) el
 * dinero de un anticipo. Mismas opciones y mensajes que el pago de un gasto.
 * Opcional: sin respuesta se contabiliza en la cuenta de Caja.
 */
export class AdvanceMoneyOriginDto extends PartialType(PayExpenseDto) {}
