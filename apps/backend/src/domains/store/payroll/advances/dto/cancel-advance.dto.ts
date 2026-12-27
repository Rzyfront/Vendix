import { PickType } from '@nestjs/swagger';
import { AdvanceMoneyOriginDto } from './advance-money-origin.dto';

/**
 * QUI-1399 — la caja abierta a la que vuelve el dinero. Solo hace falta si la
 * caja de donde salió ya cerró y hay varias abiertas de otras personas.
 */
export class CancelAdvanceDto extends PickType(AdvanceMoneyOriginDto, [
  'cash_session_id',
] as const) {}
