import {
  IsBoolean,
  IsIn,
  IsOptional,
  ValidateNested,
  IsObject,
} from 'class-validator';
import { Type } from 'class-transformer';
import { HomePanelSettingsDto } from './home-panel-settings.dto';
import { ApiProperty, ApiSchema } from '@nestjs/swagger';
import {
  GeneralSettingsDto,
  InventorySettingsDto,
  CheckoutSettingsDto,
  NotificationsSettingsDto,
  PosSettingsDto,
  ReceiptsSettingsDto,
  AppSettingsDto,
  BrandingSettingsDto,
  FontsSettingsDto,
  PublicationSettingsDto,
  OperationsSettingsDto,
  CarrierSettingsDto,
  DispatchSettingsDto,
  RestaurantSettingsDto,
  HospitalitySettingsDto,
  MembershipSettingsDto,
  VexiSettingsDto,
  VexiPublicSettingsDto,
  InvoicingSettingsDto,
  PanelUISettingsDto,
  AccountingFlowsSettingsDto,
  ModuleFlowsSettingsDto,
  AvailabilitySettingsDto,
  ServicesSettingsDto,
  ReservationsSettingsDto,
  PromotionsSettingsDto,
  ScheduledOrdersSettingsDto,
  ProductOptionsSettingsDto,
  CreditRemindersSettingsDto,
  BankReconciliationSettingsDto,
  PaymentVoiceSettingsDto,
  TransferVerificationSettingsDto,
  ReportedPaymentsSettingsDto,
  CrmSettingsDto,
} from './settings-schemas.dto';
import { VOICE_MODES, type VoiceMode } from '../interfaces/store-settings.interface';
import { EcommerceSettingsDto } from '../../ecommerce/dto/ecommerce-settings.dto';

/** QUI-1466 · Voz de toda la tienda. Cada equipo puede tener la suya. */
export class VoiceSettingsDto {
  @ApiProperty({ enum: VOICE_MODES, required: false })
  @IsOptional()
  @IsIn(VOICE_MODES)
  default_mode?: VoiceMode;
}

/**
 * Vex master switch. Declared here (not in `settings-schemas.dto.ts`) so the
 * section stays whole in one file: without a declared property, the global
 * `ValidationPipe` (`whitelist: true`) strips `vex` before the service merge
 * ever sees it and the PATCH answers 200 with the old value.
 */
export class VexSettingsDto {
  @ApiProperty({
    example: true,
    required: false,
    description:
      'Habilita el agente Vex para toda la tienda. Con false la vista /admin/vex no se monta y los turnos de Vex responden agente deshabilitado.',
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({
    example: false,
    required: false,
    description:
      'Muestra un avatar flotante de Vex en el panel. No es un chat: al tocarlo lleva a /admin/vex. Apagado por defecto.',
  })
  @IsOptional()
  @IsBoolean()
  floating_avatar?: boolean;
}

/**
 * Apps module master switch (odd/tasks/apps-module.md, D3/T8). Declared here
 * for the same reason as `VexSettingsDto`: without a declared property the
 * global `ValidationPipe` strips `apps` and the PATCH answers 200 unchanged.
 */
export class AppsSettingsDto {
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Muestra el módulo Apps en el menú lateral (Tienda en línea y Landing page pasan a colgar de Apps). Solo el propietario puede cambiarlo.',
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

@ApiSchema({ name: 'StoreUpdateSettingsDto' })
export class UpdateSettingsDto {
  @ApiProperty({ type: PromotionsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PromotionsSettingsDto)
  promotions?: PromotionsSettingsDto;

  @ApiProperty({ type: GeneralSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => GeneralSettingsDto)
  general?: GeneralSettingsDto;

  @ApiProperty({ type: InventorySettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => InventorySettingsDto)
  inventory?: InventorySettingsDto;

  @ApiProperty({ type: CheckoutSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => CheckoutSettingsDto)
  checkout?: CheckoutSettingsDto;

  @ApiProperty({ type: NotificationsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => NotificationsSettingsDto)
  notifications?: NotificationsSettingsDto;

  @ApiProperty({ type: PosSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PosSettingsDto)
  pos?: PosSettingsDto;

  @ApiProperty({ type: ReceiptsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => ReceiptsSettingsDto)
  receipts?: ReceiptsSettingsDto;

  @ApiProperty({ type: AppSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => AppSettingsDto)
  app?: AppSettingsDto;

  @ApiProperty({ type: BrandingSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => BrandingSettingsDto)
  branding?: BrandingSettingsDto;

  @ApiProperty({ type: FontsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => FontsSettingsDto)
  fonts?: FontsSettingsDto;

  @ApiProperty({ type: PublicationSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PublicationSettingsDto)
  publication?: PublicationSettingsDto;

  @ApiProperty({ type: OperationsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => OperationsSettingsDto)
  operations?: OperationsSettingsDto;

  @ApiProperty({ type: AvailabilitySettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => AvailabilitySettingsDto)
  availability?: AvailabilitySettingsDto;

  @ApiProperty({ type: DispatchSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => DispatchSettingsDto)
  dispatch?: DispatchSettingsDto;

  @ApiProperty({ type: CarrierSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => CarrierSettingsDto)
  carrier?: CarrierSettingsDto;

  @ApiProperty({ type: RestaurantSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => RestaurantSettingsDto)
  restaurant?: RestaurantSettingsDto;

  @ApiProperty({ type: MembershipSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => MembershipSettingsDto)
  membership?: MembershipSettingsDto;

  @ApiProperty({ type: HospitalitySettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => HospitalitySettingsDto)
  hospitality?: HospitalitySettingsDto;

  @ApiProperty({ type: VexiSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => VexiSettingsDto)
  vexi?: VexiSettingsDto;

  @ApiProperty({ type: VexiPublicSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => VexiPublicSettingsDto)
  vexi_public?: VexiPublicSettingsDto;

  @ApiProperty({ type: VexSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => VexSettingsDto)
  vex?: VexSettingsDto;

  @ApiProperty({ type: AppsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => AppsSettingsDto)
  apps?: AppsSettingsDto;

  @ApiProperty({ type: InvoicingSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => InvoicingSettingsDto)
  invoicing?: InvoicingSettingsDto;

  @ApiProperty({ type: PanelUISettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PanelUISettingsDto)
  panel_ui?: PanelUISettingsDto;

  @ApiProperty({ type: EcommerceSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceSettingsDto)
  ecommerce?: EcommerceSettingsDto;

  @ApiProperty({ type: AccountingFlowsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => AccountingFlowsSettingsDto)
  accounting_flows?: AccountingFlowsSettingsDto;

  @ApiProperty({ type: ModuleFlowsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => ModuleFlowsSettingsDto)
  module_flows?: ModuleFlowsSettingsDto;

  @ApiProperty({
    type: ServicesSettingsDto,
    required: false,
    description:
      'Services sub-form: whether the technician offers home service and the shop address',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ServicesSettingsDto)
  services?: ServicesSettingsDto;

  @ApiProperty({
    type: ReservationsSettingsDto,
    required: false,
    description:
      'Reservations sub-form: how booking flows behave. Today only ' +
      '`allow_direct_reschedule` is exposed; the rest (reminders, ' +
      'confirmation, check_in) is consumed by background jobs and not ' +
      'yet editable from the UI.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ReservationsSettingsDto)
  reservations?: ReservationsSettingsDto;

  @ApiProperty({ type: ScheduledOrdersSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => ScheduledOrdersSettingsDto)
  scheduled_orders?: ScheduledOrdersSettingsDto;

  @ApiProperty({
    type: HomePanelSettingsDto,
    required: false,
    description:
      'Panel Principal de la tienda (QUI-967): panel de inicio y paneles ' +
      'habilitados como pestañas, del catálogo cerrado.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => HomePanelSettingsDto)
  home_panel?: HomePanelSettingsDto;

  @ApiProperty({ type: VoiceSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => VoiceSettingsDto)
  voice?: VoiceSettingsDto;

  @ApiProperty({ type: CreditRemindersSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => CreditRemindersSettingsDto)
  credit_reminders?: CreditRemindersSettingsDto;

  @ApiProperty({ type: CrmSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => CrmSettingsDto)
  crm?: CrmSettingsDto;

  @ApiProperty({ type: BankReconciliationSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => BankReconciliationSettingsDto)
  bank_reconciliation?: BankReconciliationSettingsDto;

  @ApiProperty({ type: PaymentVoiceSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PaymentVoiceSettingsDto)
  payment_voice?: PaymentVoiceSettingsDto;

  @ApiProperty({ type: TransferVerificationSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => TransferVerificationSettingsDto)
  transfer_verification?: TransferVerificationSettingsDto;

  @ApiProperty({ type: ReportedPaymentsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => ReportedPaymentsSettingsDto)
  reported_payments?: ReportedPaymentsSettingsDto;

  @ApiProperty({ type: ProductOptionsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => ProductOptionsSettingsDto)
  product_options?: ProductOptionsSettingsDto;

  @ApiProperty({ required: false, description: 'Semantic fiscal status block' })
  @IsOptional()
  @IsObject()
  fiscal_status?: Record<string, unknown>;
}
