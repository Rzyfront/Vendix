import { IsIn, IsOptional } from 'class-validator';
import {
  REPLACEMENT_DESTINATIONS,
  ReplacementDestination,
} from '../utils/return-replacement.util';

/**
 * QUI-1127 fase 2 — where the replacement of a partial-delivery return goes
 * (Rafael, 7-dic). Default `original_order`: annexed to the original order.
 */
export class CreateReplacementDto {
  @IsOptional()
  @IsIn(REPLACEMENT_DESTINATIONS)
  destination?: ReplacementDestination;
}
