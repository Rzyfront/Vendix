// Components
export { AiReviewAckComponent } from './ai-review-ack/ai-review-ack.component';
export {
  AiDiscardToggleComponent,
  AI_DISCARDED_ROW_CLASSES,
} from './ai-discard-toggle/ai-discard-toggle.component';
export { AlertBannerComponent } from './alert-banner/alert-banner.component';
export { StationDepositLegendComponent } from './station-deposit-legend/station-deposit-legend.component';
export { ConfirmationModalComponent } from './confirmation-modal/confirmation-modal.component';
export { DianResolutionScannerModalComponent } from './dian-resolution-scanner/dian-resolution-scanner-modal.component';
export { RESOLUTION_SCAN_FIELD_LABELS } from './dian-resolution-scanner/interfaces/resolution-scan-result.interface';
export type {
  DianResolutionScanResult,
  ResolutionScanField,
  ResolutionScannerScope,
  ScannedResolutionDocumentType,
  ScannedResolutionEnvironment,
} from './dian-resolution-scanner/interfaces/resolution-scan-result.interface';
export { DianHabilitationScannerModalComponent } from './dian-habilitation-scanner/dian-habilitation-scanner-modal.component';
export {
  HABILITATION_SCAN_FIELD_LABELS,
  HABILITATION_SCAN_FIELD_KEYS,
} from './dian-habilitation-scanner/interfaces/habilitation-scan-result.interface';
export type {
  DianHabilitationScanResult,
  HabilitationScanField,
  HabilitationScanFieldKey,
  HabilitationScannerScope,
  ScannedHabilitationEnvironment,
} from './dian-habilitation-scanner/interfaces/habilitation-scan-result.interface';
export { PromptModalComponent } from './prompt-modal/prompt-modal.component';
export { ReasonChipsComponent } from './reason-chips/reason-chips.component';
export {
  ProductProfileComponent,
  ProductProfileModalComponent,
} from './product-profile/index';
export type {
  ProductProfileImage,
  ProductProfileIngredient,
  ProductProfileProduct,
  ProductProfileRecipe,
  ProductProfileVariant,
} from './product-profile/index';
export { ButtonComponent } from './button/button.component';
export { CardComponent } from './card/card.component';
export { StatsComponent } from './stats/stats.component';
export { ChartComponent } from './chart';
export { InputComponent } from './input/input.component';
export { InputButtonsComponent } from './input-buttons/input-buttons.component';
export { PasswordRequirementsComponent } from './password-requirements/password-requirements.component';
export { SpinnerComponent } from './spinner/spinner.component';
export { ModalComponent } from './modal/modal.component';
export { ItemCancellationModalComponent } from './item-cancellation-modal/item-cancellation-modal.component';
export type { ItemCancellationSubmit } from './item-cancellation-modal/item-cancellation-modal.component';
export {
  partialCancelFields,
  partialCancelMaxUnits,
  partialCancelPromoNotice,
} from './item-cancellation-modal/item-cancellation-units';
export type {
  ItemCancellationDestination,
  ItemCancellationPreview,
  CancellationPreviewLine,
  CancellationPreviewOrder,
} from './item-cancellation-modal/item-cancellation-totals';
export {
  previewItemCancellation,
  rederivePercentageTip,
  cancellationTypeForDestination,
} from './item-cancellation-modal/item-cancellation-totals';
export { ProductPickerModalComponent } from './product-picker-modal';
export type { ProductPickerOption } from './product-picker-modal';
export { TaxSelectorComponent } from './tax-selector';
export type { TaxOption, TaxSelection } from './tax-selector';
export { TaxInclusiveChipComponent } from './tax-inclusive-chip/tax-inclusive-chip.component';
export { ToggleComponent } from './toggle/toggle.component';
export { TemplateAssignmentComponent } from './template-assignment/template-assignment.component';
export { SettingToggleComponent } from './setting-toggle/setting-toggle.component';
export { PanelUiModulesEditorComponent } from './panel-ui-modules-editor/panel-ui-modules-editor.component';
export { DropdownComponent } from './dropdown/dropdown.component';
export { ToastContainerComponent } from './toast/toast-container.component';
export { ToastService } from './toast/toast.service';
export { DialogService } from './dialog/dialog.service';
export { IconComponent } from './icon/icon.component';
export { CameraComponent } from './camera/camera.component';
export { ImageSourceModalComponent } from './image-source-modal/image-source-modal.component';
export { IconPickerComponent } from './icon-picker/icon-picker.component';
export { InputsearchComponent } from './inputsearch/inputsearch.component';
export { TableComponent } from './table/table.component';
export { RowActionsMenuComponent } from './row-actions-menu/row-actions-menu.component';
export { TooltipComponent } from './tooltip/tooltip.component';
export { TableNotePillComponent } from './table-note-pill/table-note-pill.component';
export { SelectorComponent } from './selector/selector.component';
export { BankPickerComponent } from './bank-picker/bank-picker.component';
export type { BankChoice } from './bank-picker/bank-picker.component';
export { MultiSelectorComponent } from './multi-selector/multi-selector.component';
export {
  DocumentIdentityFieldsComponent,
  EMPTY_DOCUMENT_IDENTITY,
} from './document-identity-fields/document-identity-fields.component';
export type { DocumentIdentityValue } from './document-identity-fields/document-identity-fields.component';
export { TextareaComponent } from './textarea/textarea.component';
export { QuantityControlComponent } from './quantity-control/quantity-control.component';
export {
  OnboardingModalComponent,
  EmailVerificationStepComponent,
  UserSetupStepComponent,
  OrganizationSetupStepComponent,
  StoreSetupStepComponent,
  AppConfigStepComponent,
  CompletionStepComponent,
} from './onboarding-modal';
export { StickyHeaderComponent } from './sticky-header/sticky-header.component';
export { BadgeComponent } from './badge/badge.component';
export { ItemListComponent } from './item-list/item-list.component';
export { ResponsiveDataViewComponent } from './responsive-data-view/responsive-data-view.component';
export { OptionsDropdownComponent } from './options-dropdown';
export { ListSearchBarComponent } from './list-search-bar/list-search-bar.component';
export type { ListSearchBarOffset } from './list-search-bar/list-search-bar.component';
export { TimelineComponent } from './timeline/timeline.component';
export { TourModalComponent } from './tour/tour-modal/tour-modal.component';
export { ImageLightboxComponent } from './image-lightbox/image-lightbox.component';
export { PaginationComponent } from './pagination/pagination.component';
export { FileUploadDropzoneComponent } from './file-upload-dropzone/file-upload-dropzone.component';
export { HelpSearchOverlayComponent } from './help-search-overlay/help-search-overlay.component';
export { MarkdownEditorComponent } from './markdown-editor/markdown-editor.component';
export { ScrollableTabsComponent } from './scrollable-tabs/scrollable-tabs.component';
export { StepsLineComponent } from './steps-line/steps-line.component';
export { ExpandableCardComponent } from './expandable-card/expandable-card.component';
export { ModuleCardComponent } from './module-card/module-card.component';
export type { ModuleCardMove, ModuleCardVariant } from './module-card/module-card.component';
export { EmptyStateComponent } from './empty-state/empty-state.component';
export { PricingCardComponent } from './pricing-card/pricing-card.component';
export type { PricingCardPlan, PricingCardFeature } from './pricing-card/pricing-card.component';
export { SubscriptionBannerComponent } from './subscription-banner/subscription-banner.component';
export { AiPaywallModalComponent } from './ai-paywall-modal/ai-paywall-modal.component';
export { DateRangePickerComponent } from './date-range-picker/date-range-picker.component';
export { DiffViewerComponent } from './diff-viewer/diff-viewer.component';
export { DianTechnicalResponseComponent } from './dian-technical-response/dian-technical-response.component';
export type { DianTechnicalResponseData } from './dian-technical-response/dian-technical-response.component';
export { StoreFiscalIdentityFormComponent } from './store-fiscal-identity-form/store-fiscal-identity-form.component';
export { StoreUserSelectComponent } from './store-user-select/store-user-select.component';
export { AccountSelectComponent } from './account-select/account-select.component';
export { StoreUserMultiSelectComponent } from './store-user-multi-select/store-user-multi-select.component';
export { SaveRequirementsModalComponent } from './save-requirements-modal/save-requirements-modal.component';
export { StoreUnavailableBannerComponent } from './store-unavailable-banner/store-unavailable-banner.component';
export { PromotionStackComponent } from './promotion-stack/promotion-stack.component';
export type {
  PromotionStackItem,
  PromotionStackMode,
  PromotionType,
  PromotionScope,
} from './promotion-stack/promotion-stack.component';
export { DomainResolutionErrorComponent } from './domain-resolution-error/domain-resolution-error.component';
export type { DomainResolutionErrorKind } from './domain-resolution-error/domain-resolution-error.component';
export { MapViewComponent } from './map-view/map-view.component';
export type { LatLng, MapMarker } from './map-view/map-view.component';
export { DianMunicipalitySelectComponent } from './dian-municipality-select/dian-municipality-select.component';
export { AddressFormFieldsComponent } from './address-form-fields/address-form-fields.component';
export type {
  LatLng as AddressLatLng,
  AddressPayload,
} from './address-form-fields/address-form-fields.component';
export { ColorPickerComponent } from './color-picker/color-picker.component';
export {
  UserAvatarComponent,
  resolveAvatarSrc,
} from './user-avatar/user-avatar.component';
export { UserSelectComponent } from './user-select/user-select.component';
export type { UserPickerOption } from './user-select/user-select.component';
export { DispatchNoteAddressEditorComponent } from './dispatch-note-address-editor/dispatch-note-address-editor.component';
export { DispatchNoteAddressService } from './dispatch-note-address-editor/dispatch-note-address-editor.service';
export type { DispatchNoteAddressPayload } from './dispatch-note-address-editor/dispatch-note-address-editor.service';

// Payment collector (reusable, capability-driven charge widget — Phase 3)
export { PaymentCollectorComponent } from './payment-collector/payment-collector.component';
export { PaymentModalComponent } from './payment-collector/payment-modal.component';
export { PaymentWompiFieldsComponent } from './payment-collector/payment-wompi-fields.component';
export { PaymentCreditFieldsComponent } from './payment-collector/payment-credit-fields.component';
export { DEFAULT_CONFIG_BY_CONTEXT } from './payment-collector/payment-collector.model';
export type {
  PaymentCollectorConfig,
  PaymentSubmit,
  PaymentContext,
  PaymentMode,
  CreditTerms,
  WompiSlice,
  ManualPaymentMethod,
} from './payment-collector/payment-collector.model';

// Services
export { TourService } from './tour/services/tour.service';
export { StoreUserLookupService } from '../services/store-user-lookup.service';

// Types
export type { TourConfig, TourStep } from './tour/services/tour.service';
export type {
  StoreUserOption,
  StoreUserSearchOptions,
} from '../services/store-user-lookup.service';

// Types
export type { AlertBannerVariant } from './alert-banner/alert-banner.component';
export type { FormStyleVariant } from '../types/form.types';
export type { BadgeVariant } from './badge/badge.component';
export type { ButtonVariant, ButtonSize } from './button/button.component';
export type { InputType, InputSize } from './input/input.component';
export type { InputButtonOption } from './input-buttons/input-buttons.component';
export type { SpinnerSize } from './spinner/spinner.component';
export type { ModalSize } from './modal/modal.component';
export type {
  SaveRequirement,
  SaveRequirementAction,
  SaveRequirementActionKind,
  SaveRequirementSeverity,
} from './save-requirements-modal/save-requirements.interface';
export type { InputSearchSize } from './inputsearch/inputsearch.component';
export type {
  TableColumn,
  TableAction,
  TableSize,
  SortDirection,
  TableActionsDisplay,
} from './table/table.component';
export type {
  TooltipSize,
  TooltipPosition,
  TooltipColor,
} from './tooltip/tooltip.component';
export type {
  SelectorOption,
  SelectorSize,
  SelectorVariant,
} from './selector/selector.component';
export type {
  MultiSelectorOption,
  MultiSelectorSize,
} from './multi-selector/multi-selector.component';
export type { QuantityControlSize } from './quantity-control/quantity-control.component';
export type { PaginationInfoStyle } from './pagination/pagination.component';
export type { ExtendedChartType, ChartTheme, EChartsOption } from './chart';
export type {
  StickyHeaderActionButton,
  StickyHeaderTab,
  StickyHeaderVariant,
  StickyHeaderBadgeColor,
} from './sticky-header/sticky-header.component';
export type {
  ItemListCardConfig,
  ItemListDetailField,
  ItemListSize,
} from './item-list/item-list.interfaces';
export type {
  FilterConfig,
  FilterType,
  DropdownAction,
  FilterValues,
  HeaderPinConfig,
} from './options-dropdown';
export type {
  TimelineStep,
  TimelineStepStatus,
  TimelineVariant,
  TimelineSize,
} from './timeline/timeline.interfaces';
export type {
  ScrollableTab,
  ScrollableTabSize,
} from './scrollable-tabs/scrollable-tabs.component';
export type {
  StepsLineItem,
  StepsLineSize,
} from './steps-line/steps-line.component';
export { CHART_THEMES } from './chart';

// Directives
export { CurrencyInputDirective } from '../directives/currency-input.directive';

/**
 * DIAN compartido — una sola implementación gobierna el panel del comerciante y
 * la consola de super admin. Ver `./dian/index.ts`.
 */
export {
  DianDocumentTypeCardComponent,
  DianCertificatePanelComponent,
  DianTestSetPanelComponent,
  DianResolutionFormComponent,
  FISCAL_DOCUMENT_TYPES,
  DIAN_CONFIGURATION_TYPES,
  DIAN_CONFIGURATION_TYPE_LABELS,
  FISCAL_DOCUMENT_REQUIREMENTS,
  RESOLUTION_DOCUMENT_TYPES,
  DIAN_ENABLEMENT_STATUS_LABELS,
  DIAN_ENVIRONMENT_LABELS,
  CERTIFICATE_EXPIRY_ALERT_DAYS,
  RESOLUTION_RANGE_WARNING_PERCENT,
  isFiscalDocumentType,
  requirementsFor,
  configurationTypeFor,
  defaultDocumentTypeFor,
  documentTypesFor,
  requiresAuthorizedRange,
  acceptsTechnicalKey,
  resolutionDocumentTypesFor,
  validateResolutionDraft,
  isBlockingCheck,
  isActionableCheck,
  summarizeReadiness,
  warningDetail,
} from './dian';
export type {
  DianResolutionFormValue,
  FiscalDocumentType,
  DianConfigurationType,
  FiscalKeyAlgorithm,
  FiscalDocumentRequirements,
  FiscalRequirementViolation,
  FiscalResolutionDraft,
  ProductionReadinessCheck,
  ProductionReadinessReport,
  FiscalReadinessResolution,
  FiscalReadinessAxis,
  FiscalReadinessResponse,
  DianEnablementStatus,
  DianCertificateState,
  ReadinessSummary,
} from './dian';
export {
  GamifiedIncentiveBarComponent,
  type IncentiveProgressData,
} from './gamified-incentive-bar/gamified-incentive-bar.component';

export { CustomerSelectComponent, toCustomerSelectOption, type CustomerSelectOption } from './customer-select/customer-select.component';
export { AttachmentListComponent } from './attachment-list/attachment-list.component';
export { formatFileSize, attachmentKind, type AttachmentItem, type AttachmentKind } from './attachment-list/attachment-list.util';
