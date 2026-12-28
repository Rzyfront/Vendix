import { OmitType } from '@nestjs/mapped-types';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  RETURN_DECISIONS,
  RETURN_PRODUCT_ACTIONS,
  type ReturnDecision,
  type ReturnProductAction,
} from '../utils/return-decision.util';
import {
  INTEREST_OWED_ANSWERS,
  INTEREST_PAID_ANSWERS,
  type InterestOwedAnswer,
  type InterestPaidAnswer,
} from '../../shared/credit-interest-return.util';
import { InterestSeenDto, REFUND_TIP_MODES, type RefundTipMode } from './create-refund.dto';
import { CreateMoneyRefundDto } from './refund-money.dto';

const trimmed = Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class ReturnDecisionLineDto {
  @IsInt()
  order_item_id!: number;

  @IsInt()
  @Min(1)
  quantity!: number;

  /** Siempre la elige la persona. */
  @IsIn(RETURN_DECISIONS, { message: 'Elige qué hacemos con cada producto.' })
  decision!: ReturnDecision;

  @IsIn(RETURN_PRODUCT_ACTIONS, { message: 'Elige qué pasa con el producto devuelto.' })
  inventory_action!: ReturnProductAction;

  @IsOptional()
  @IsInt()
  location_id?: number;

  /** Ver `CreateRefundItemDto.route_returned_quantity`. */
  @IsOptional()
  @IsInt()
  @Min(0)
  route_returned_quantity?: number;

  /** Seriales de esta devolución. Obligatorios si el cliente tiene más de los que devuelve. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsInt({ each: true })
  returned_serial_ids?: number[];

  /** Seriales que se entregan de reposición. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsInt({ each: true })
  replacement_serial_ids?: number[];

  /** Motivo propio de la línea (la baja de un plato). Sin él, el de la devolución. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  /** Queda pendiente: se entrega cuando haya existencias. */
  @IsOptional()
  @IsBoolean()
  replace_later?: boolean;
}

/** Cómo sale el dinero de las líneas que se devuelven completas. */
export class ReturnMoneyDto {
  /** Solo para «devolver el dinero»; el saldo a favor siempre va a la billetera. */
  @IsOptional()
  @IsIn(['original_payment', 'cash', 'bank_transfer'])
  refund_method?: 'original_payment' | 'cash' | 'bank_transfer';

  @IsBoolean()
  include_shipping!: boolean;

  @IsOptional()
  @IsIn(REFUND_TIP_MODES)
  tip_mode?: RefundTipMode;

  @IsOptional()
  @IsNumber({}, { message: 'El valor de la propina debe ser un número válido' })
  tip_amount?: number;

  /** Cuenta de donde sale la transferencia (auditoría, igual que el reembolso). */
  @IsOptional()
  @IsInt()
  bank_account_id?: number;

  @IsOptional()
  @IsBoolean()
  confirm_voided_payment?: boolean;

  /** Ver `CreateRefundDto.interest_owed`: vale para toda la devolución. */
  @IsOptional()
  @IsIn(INTEREST_OWED_ANSWERS, {
    message: 'Elige qué hacemos con los intereses que aún debe: quitarlos o que los siga debiendo.',
  })
  interest_owed?: InterestOwedAnswer;

  @IsOptional()
  @IsIn(INTEREST_PAID_ANSWERS, {
    message: 'Elige qué hacemos con los intereses que ya pagó: devolverlos o que la tienda los conserve.',
  })
  interest_paid?: InterestPaidAnswer;

  /** Intereses que vio la persona de lo que sale en dinero. */
  @IsOptional()
  @ValidateNested()
  @Type(() => InterestSeenDto)
  interest_seen?: InterestSeenDto;

  /** Y de lo que queda como saldo a favor. */
  @IsOptional()
  @ValidateNested()
  @Type(() => InterestSeenDto)
  credit_interest_seen?: InterestSeenDto;
}

/** Devolver solo una parte del dinero: la pregunta de QUI-1397. */
export class ReturnPartialMoneyDto extends OmitType(CreateMoneyRefundDto, ['reason'] as const) {}

export class CreateReturnDecisionDto {
  /** Un envío de la pantalla: repetirlo no registra ni mueve nada otra vez. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  request_key!: string;

  /** Lo que vio la persona (`version`): si algo cambió, revisa otra vez. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  expected_version?: string;

  @trimmed
  @IsString()
  @IsNotEmpty({ message: 'Escribe el motivo.' })
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'Elige al menos un producto.' })
  @ArrayMaxSize(200)
  @ArrayUnique((line: ReturnDecisionLineDto) => line?.order_item_id, {
    message: 'Cada producto va una sola vez.',
  })
  @ValidateNested({ each: true })
  @Type(() => ReturnDecisionLineDto)
  lines!: ReturnDecisionLineDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => ReturnMoneyDto)
  money?: ReturnMoneyDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => ReturnPartialMoneyDto)
  partial?: ReturnPartialMoneyDto;
}

export class DeliverReplacementDto {
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsInt({ each: true })
  replacement_serial_ids?: number[];
}
