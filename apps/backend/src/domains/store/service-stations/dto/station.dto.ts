import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsArray,
  IsDateString,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  ValidateNested,
  MinLength,
  ArrayUnique,
  ArrayMaxSize,
  Max,
  MaxLength,
  Matches,
  Min,
  ValidateIf,
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';
import { StationBookingOfferDto } from '../booking-offer/booking-offer.dto';

/** Tope de `rental_block_price`: columna Decimal(12, 2). */
export const RENTAL_BLOCK_PRICE_MAX = 9_999_999_999.99;

/**
 * El alquiler por bloque se configura o se quita completo: si llega `rental_block_minutes`
 * o `rental_block_price`, el otro tiene que venir también, ambos con valor o ambos null.
 * Va en los dos campos porque `@IsOptional` omite el validador del que llega vacío.
 */
function IsRentalBlockPair(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'IsRentalBlockPair',
      target: object.constructor,
      propertyName,
      options: {
        message: 'rental_block_minutes y rental_block_price deben enviarse juntos (ambos con valor o ambos null)',
        ...validationOptions,
      },
      validator: {
        validate(_value: unknown, args: ValidationArguments) {
          const dto = args.object as { rental_block_minutes?: number | null; rental_block_price?: number | null };
          const minutes = dto.rental_block_minutes;
          const price = dto.rental_block_price;
          if (minutes === undefined && price === undefined) return true;
          return minutes !== undefined && price !== undefined && (minutes === null) === (price === null);
        },
      },
    });
  };
}

/** Deposit amount ceiling: column Decimal(12, 2). */
export const DEPOSIT_AMOUNT_MAX = 9_999_999_999.99;

/**
 * Charge-to-book coherence (S17): `partial` takes exactly one of percent or amount;
 * `none` and `full` take neither (null clears them). Without a mode in the body
 * (update) the service checks against the stored mode.
 */
function IsPrepayModeCoherent(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'IsPrepayModeCoherent',
      target: object.constructor,
      propertyName,
      options: {
        message: 'El cobro parcial lleva un porcentaje o un monto (solo uno); el total o ninguno no llevan ninguno de los dos',
        ...validationOptions,
      },
      validator: {
        validate(_value: unknown, args: ValidationArguments) {
          const dto = args.object as StationDepositRulesDto;
          const hasPercent = dto.booking_prepay_percent != null;
          const hasAmount = dto.booking_prepay_amount != null;
          if (dto.booking_prepay_mode === 'partial') return hasPercent !== hasAmount;
          if (dto.booking_prepay_mode === 'none' || dto.booking_prepay_mode === 'full') return !hasPercent && !hasAmount;
          return true;
        },
      },
    });
  };
}

/**
 * Deposit and booking rules of a station (S1). Shared by create and update so both
 * validate the same way. `deposit_amount` is required whenever the policy is set to
 * something other than `none`; on update the service also checks the stored policy.
 */
export class StationDepositRulesDto {
  /** QUI-1167: true = la estación se usa sin servicio (solo el espacio y sus consumos). */
  @IsOptional()
  @IsBoolean()
  service_optional?: boolean;

  /** QUI-1167: true = la estación se usa sin proveedor aunque tenga personal asignado. */
  @IsOptional()
  @IsBoolean()
  provider_optional?: boolean;

  /** none = no deposit, optional = can be asked, required = needed to book or open. */
  @IsOptional()
  @IsIn(['none', 'optional', 'required'])
  deposit_policy?: 'none' | 'optional' | 'required';

  /**
   * Minimum deposit; required when the policy is not `none` and the minimum is a fixed amount.
   * In `percent` mode it is an optional floor.
   */
  @ValidateIf((o: StationDepositRulesDto) =>
    (o.deposit_policy !== undefined && o.deposit_policy !== 'none' && o.deposit_amount_mode !== 'percent') ||
    (o.deposit_amount !== undefined && o.deposit_amount !== null))
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(DEPOSIT_AMOUNT_MAX)
  deposit_amount?: number | null;

  /** Paquete estaciones: fixed = `deposit_amount` is the minimum; percent = `deposit_percent` of the attention base. */
  @IsOptional()
  @IsIn(['fixed', 'percent'])
  deposit_amount_mode?: 'fixed' | 'percent';

  /** Share of the attention base asked as the minimum deposit (percent mode). */
  @ValidateIf((o: StationDepositRulesDto) => o.deposit_amount_mode === 'percent' || (o.deposit_percent !== undefined && o.deposit_percent !== null))
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100)
  deposit_percent?: number | null;

  /** Paquete estaciones: false = the attention takes no consumption (only its service and time). */
  @IsOptional()
  @IsBoolean()
  accumulates_consumption?: boolean;

  /** Paquete estaciones: time = rental by time blocks; fixed = the block price once, whatever the time. */
  @IsOptional()
  @IsIn(['time', 'fixed'])
  pricing_mode?: 'time' | 'fixed';

  /** Paquete estaciones: true = never opened as a walk-in, only from a booking. */
  @IsOptional()
  @IsBoolean()
  booking_only?: boolean;

  /** Paquete estaciones: what a late cancellation retains: all, a percent or an amount of what was paid. */
  @IsOptional()
  @IsIn(['all', 'percent', 'amount'])
  cancel_retention_mode?: 'all' | 'percent' | 'amount';

  /** Percent (0.01-100) or amount retained on a late cancellation; required unless the mode is `all`. */
  @ValidateIf((o: StationDepositRulesDto) =>
    o.cancel_retention_mode === 'percent' || o.cancel_retention_mode === 'amount' ||
    (o.cancel_retention_value !== undefined && o.cancel_retention_value !== null))
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(DEPOSIT_AMOUNT_MAX)
  cancel_retention_value?: number | null;

  /** Paquete estaciones: true = the rules of the station type template are applied over this station. */
  @IsOptional()
  @IsBoolean()
  inherits_type_rules?: boolean;

  /** What happens when the consumption passes the deposit. */
  @IsOptional()
  @IsIn(['recharge', 'overflow'])
  deposit_exhausted_policy?: 'recharge' | 'overflow';

  /** What happens with the leftover. */
  @IsOptional()
  @IsIn(['refund_or_credit', 'minimum_spend'])
  leftover_policy?: 'refund_or_credit' | 'minimum_spend';

  /** fixed = start and end; free = start only. */
  @IsOptional()
  @IsIn(['fixed', 'free'])
  booking_duration_mode?: 'fixed' | 'free';

  /** Minutes an unpaid hold lasts (D11). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(1440)
  hold_minutes?: number;

  /** Block taken by an open-ended booking when the station has no earlier close (D9). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(30)
  @Max(2880)
  open_end_block_minutes?: number;

  /** Hours before the start up to which a cancellation returns the deposit (null = no refund: always late). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(8760) // one year
  cancel_refund_hours?: number | null;

  /** Tax category of the "Gastos de reserva" line (null = no tax). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  reservation_fee_tax_category_id?: number | null;

  /** Unit the rental block is shown in (minutes stay the stored measure). */
  @IsOptional()
  @IsIn(['minute', 'hour', 'day'])
  rental_block_unit?: 'minute' | 'hour' | 'day';

  /** elapsed = charge the time used; planned = charge the booked time even if it ends early. */
  @IsOptional()
  @IsIn(['elapsed', 'planned'])
  rental_billing_mode?: 'elapsed' | 'planned';

  /** at_start = charge the rental when the session opens; at_end = at checkout. */
  @IsOptional()
  @IsIn(['at_start', 'at_end'])
  rental_charge_timing?: 'at_start' | 'at_end';

  /**
   * «Al abrir»: true = the rental goes on the same account as the consumption; false = its own
   * rental order (previous behavior, kept by stations created before the change).
   */
  @IsOptional()
  @IsBoolean()
  rental_at_start_same_account?: boolean;

  /** Charge to book a rental: none, the full quote or part of it. */
  @IsOptional()
  @IsIn(['none', 'full', 'partial'])
  @IsPrepayModeCoherent()
  booking_prepay_mode?: 'none' | 'full' | 'partial';

  /** Share of the quote charged to book (partial mode). */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99.99)
  booking_prepay_percent?: number | null;

  /** Fixed amount charged to book (partial mode). */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(DEPOSIT_AMOUNT_MAX)
  booking_prepay_amount?: number | null;
}

/**
 * Paquete estaciones: rule keys a station-type template carries. A station with `inherits_type_rules`
 * gets exactly these keys copied from the template of its type; every other column stays its own.
 */
export const STATION_TYPE_RULE_KEYS = [
  'deposit_policy',
  'deposit_amount_mode',
  'deposit_amount',
  'deposit_percent',
  'deposit_exhausted_policy',
  'leftover_policy',
  'accumulates_consumption',
  'pricing_mode',
  'booking_only',
  'rental_billing_mode',
  'rental_charge_timing',
  'rental_at_start_same_account',
  'booking_prepay_mode',
  'booking_prepay_percent',
  'booking_prepay_amount',
  'hold_minutes',
  'cancel_refund_hours',
  'cancel_retention_mode',
  'cancel_retention_value',
  'booking_duration_mode',
] as const satisfies ReadonlyArray<keyof StationDepositRulesDto>;

export type StationTypeRuleKey = (typeof STATION_TYPE_RULE_KEYS)[number];

export const STATION_TYPES = ['carro', 'moto', 'peluqueria', 'barberia', 'salon_belleza', 'general', 'celular', 'cava', 'cancha', 'sala', 'finca'] as const;

/** Body of `PUT /store/service-stations/type-rules/:station_type`. Only the template keys are kept. */
export class StationTypeRulesBodyDto {
  @ValidateNested()
  @Type(() => StationDepositRulesDto)
  rules: StationDepositRulesDto;
}

export class CreateServiceStationDto extends StationDepositRulesDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name: string;

  @IsOptional()
  @IsIn(['carro', 'moto', 'peluqueria', 'barberia', 'salon_belleza', 'general', 'celular', 'cava', 'cancha', 'sala', 'finca'])
  station_type?: 'carro' | 'moto' | 'peluqueria' | 'barberia' | 'salon_belleza' | 'general' | 'celular' | 'cava' | 'cancha' | 'sala' | 'finca';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1)
  capacity?: number;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';

  @IsOptional()
  @IsBoolean()
  track_time?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1440)
  target_minutes?: number | null;

  /** Alquiler por bloque: minutos de cada bloque (null = sin alquiler). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1440)
  @IsRentalBlockPair()
  rental_block_minutes?: number | null;

  /** Alquiler por bloque: precio de cada bloque (null = sin alquiler). */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(RENTAL_BLOCK_PRICE_MAX)
  @IsRentalBlockPair()
  rental_block_price?: number | null;

  /**
   * Impuesto del alquiler: categoría IVA/INC con una sola tasa > 0, igual que la tarifa de
   * envío (null = sin impuesto). La elegibilidad la valida `ShippingTaxService`.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  rental_tax_category_id?: number | null;

  /** Modo del impuesto del alquiler: true = incluido en el precio del bloque, false = agregado encima. */
  @IsOptional()
  @IsBoolean()
  rental_tax_is_inclusive?: boolean;

  /** Formulario de Recolección de datos que se diligencia al ingresar a esta estación (null = el del servicio). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  intake_template_id?: number | null;

  /** QUI-1413: how it is booked. Present = the station keeps its own service; absent = nothing about it changes. */
  @IsOptional()
  @ValidateNested()
  @Type(() => StationBookingOfferDto)
  booking_offer?: StationBookingOfferDto;
}

export class UpdateServiceStationDto extends StationDepositRulesDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsIn(['carro', 'moto', 'peluqueria', 'barberia', 'salon_belleza', 'general', 'celular', 'cava', 'cancha', 'sala', 'finca'])
  station_type?: 'carro' | 'moto' | 'peluqueria' | 'barberia' | 'salon_belleza' | 'general' | 'celular' | 'cava' | 'cancha' | 'sala' | 'finca';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1)
  capacity?: number;

  @IsOptional()
  @IsIn(['active', 'inactive'])
  status?: 'active' | 'inactive';

  @IsOptional()
  @IsBoolean()
  track_time?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1440)
  target_minutes?: number | null;

  /** Alquiler por bloque: minutos de cada bloque (null = sin alquiler). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1440)
  @IsRentalBlockPair()
  rental_block_minutes?: number | null;

  /** Alquiler por bloque: precio de cada bloque (null = sin alquiler). */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(RENTAL_BLOCK_PRICE_MAX)
  @IsRentalBlockPair()
  rental_block_price?: number | null;

  /**
   * Impuesto del alquiler: categoría IVA/INC con una sola tasa > 0, igual que la tarifa de
   * envío (null = sin impuesto). La elegibilidad la valida `ShippingTaxService`.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  rental_tax_category_id?: number | null;

  /** Modo del impuesto del alquiler: true = incluido en el precio del bloque, false = agregado encima. */
  @IsOptional()
  @IsBoolean()
  rental_tax_is_inclusive?: boolean;

  /** Formulario de Recolección de datos que se diligencia al ingresar a esta estación (null = el del servicio). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  intake_template_id?: number | null;

  /** QUI-1413: how it is booked. Present = the station keeps its own service; absent = nothing about it changes. */
  @IsOptional()
  @ValidateNested()
  @Type(() => StationBookingOfferDto)
  booking_offer?: StationBookingOfferDto;
}

/** Estaciones donde se presta un servicio (vista desde el producto). */
export class SetProductStationsDto {
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  station_ids: number[];
}

export class SetStationServicesDto {
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  product_ids: number[];
}

export class SetStationProvidersDto {
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  provider_ids: number[];
}

export class StationScheduleBlockDto {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(6)
  weekday: number;

  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  start_time: string;

  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  end_time: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class SetStationSchedulesDto {
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => StationScheduleBlockDto)
  schedules: StationScheduleBlockDto[];
}

export class CreateStationExceptionDto {
  @IsDateString()
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/i, {
    message: 'start_at debe incluir zona horaria explícita',
  })
  start_at: string;

  @IsDateString()
  @Matches(/(?:Z|[+-]\d{2}:\d{2})$/i, {
    message: 'end_at debe incluir zona horaria explícita',
  })
  end_at: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}
