import { IsBoolean, IsIn, IsInt, Max, Min, ValidateIf } from 'class-validator';
import {
  MAX_DUE_DAYS,
  PURCHASE_DUE_RULES,
  type PurchaseDueRule,
} from '../utils/ap-due-date.util';

/** QUI-1453 — «¿Cuándo vence una compra a cuotas?» en la configuración. */
export class SavePurchaseDueRuleDto {
  @IsIn(PURCHASE_DUE_RULES)
  rule!: PurchaseDueRule;

  @ValidateIf((o: SavePurchaseDueRuleDto) => o.rule === 'days')
  @IsInt()
  @Min(1)
  @Max(MAX_DUE_DAYS)
  days?: number;

  /** `true`: también las compras abiertas. Se exige: nunca se decide solo. */
  @IsBoolean()
  apply_to_open!: boolean;
}

/** La regla de una sola compra; `store` = volver a la de la configuración. */
export class SetPurchaseDueRuleDto {
  @IsIn([...PURCHASE_DUE_RULES, 'store'])
  rule!: PurchaseDueRule | 'store';

  @ValidateIf((o: SetPurchaseDueRuleDto) => o.rule === 'days')
  @IsInt()
  @Min(1)
  @Max(MAX_DUE_DAYS)
  days?: number;
}
