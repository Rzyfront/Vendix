import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import {
  AI_TOPUP_VAT_TREATMENTS,
  AiTopupVatTreatment,
} from '../../../../store/subscriptions/config/ai-topup.config';

export class UpdateAiTopupInvoicingDto {
  @IsBoolean()
  enabled!: boolean;

  @IsOptional()
  @IsIn(AI_TOPUP_VAT_TREATMENTS, { message: 'Escoge un IVA válido.' })
  vat?: AiTopupVatTreatment;
}

export class AiTopupInvoiceListQueryDto {
  @IsOptional()
  @IsIn(['undecided', 'attention', 'all'])
  view?: 'undecided' | 'attention' | 'all';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class AiTopupInvoiceDecisionDto {
  @IsIn(['invoice', 'skip'])
  decision!: 'invoice' | 'skip';
}

export class AiTopupInvoicePdfQueryDto {
  @IsOptional()
  @IsIn(['invoice', 'credit_note'])
  document?: 'invoice' | 'credit_note';
}
