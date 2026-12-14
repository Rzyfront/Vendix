import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  SpinnerComponent,
  StoreUserSelectComponent,
} from '../../../../../../../shared/components';
import { getDocumentTypeLabel } from '../../../../../../../shared/constants/document-types';
import { getFiscalResponsibilityLabel } from '../../../../../../../shared/constants/fiscal-responsibilities.constants';
import { formatDateOnlyUTC, formatStoreDateTime } from '../../../../../../../shared/utils/date.util';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import {
  CONSENT_KIND_LABELS,
  CONSENT_SOURCE_LABELS,
} from '../../../../../../../shared/constants/marketing-consent.constants';
import { CustomerDataSheetComponent } from '../../../components/customer-data-sheet/customer-data-sheet.component';
import { CustomerLocationsComponent } from '../../../components/customer-locations/customer-locations.component';
import { CustomerModalComponent } from '../../../components/customer-modal/customer-modal.component';
import {
  personName,
  type CrmAdOrigin,
  type CrmConsent,
  type CrmConsentEvent,
  type CrmConsentKind,
  type CrmCustomerSource,
} from '../../../crm/shared/crm.interface';
import {
  CRM_CONSENT_LABELS,
  CRM_SHORT_DATE_TIME,
  CRM_SOURCE_LABELS,
  adLabel,
  safeAdUrl,
} from '../../../crm/shared/crm.utils';
import type { CreateCustomerRequest, UpdateCustomerRequest } from '../../../models/customer.model';
import { CustomerProfileStore } from '../customer-profile.store';
import { getTaxRegimeLabel } from './customer-fiscal-labels';
import { CustomerProfileSideGroupComponent } from './profile-side-group.component';

const CONSENT_CHANNELS = [
  { key: 'whatsapp', label: 'WhatsApp' },
  { key: 'sms', label: 'SMS' },
  { key: 'email', label: 'Correo' },
  { key: 'ai_ads', label: 'Publicidad inteligente' },
] as const;

const SEGMENT_CHIP =
  'inline-flex h-7 max-w-full items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-2.5 text-xs font-semibold text-primary-on-tint';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Same pattern as the backend customer DTO (`create-customer.dto.ts`).
const PHONE_PATTERN = /^[\d+#*\s()-]*$/;


/** Pencil buttons: 44 px touch target on mobile, compact on desktop. */
const EDIT_BUTTON =
  'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md p-1.5 text-text-secondary hover:bg-primary/10 hover:text-primary lg:min-h-0 lg:min-w-0';

/**
 * Collapsible left column of the customer profile: contact, fiscal data,
 * addresses, contact permissions, segments, owner, origin and data sheet.
 * Everything is edited in place; the fiscal form and the addresses reuse the
 * existing modals over the profile.
 */
@Component({
  selector: 'app-customer-profile-sidebar',
  standalone: true,
  imports: [
    FormsModule,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    SpinnerComponent,
    StoreUserSelectComponent,
    CustomerDataSheetComponent,
    CustomerLocationsComponent,
    CustomerModalComponent,
    CustomerProfileSideGroupComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (store.customerLoading() && !store.customer()) {
      <div class="flex justify-center py-8"><app-spinner></app-spinner></div>
    } @else if (store.customer(); as customer) {
      <div class="flex flex-col gap-3">
        <!-- Contacto -->
        <app-customer-profile-side-group title="Contacto" icon="user" [(expanded)]="contactExpanded">
          @if (store.canUpdate() && !editingContact()) {
            <button
              slot="actions"
              type="button"
              [class]="editButton"
              aria-label="Editar contacto"
              (click)="startContactEdit()"
            >
              <app-icon name="pencil" [size]="14"></app-icon>
            </button>
          }
          @if (editingContact()) {
            <form class="flex flex-col gap-2" (submit)="$event.preventDefault(); saveContact()">
              @if (isJuridica()) {
                <app-input
                  label="Razón social"
                  size="sm"
                  [maxlength]="200"
                  [required]="true"
                  [error]="legalNameError()"
                  [ngModel]="legalName()"
                  [ngModelOptions]="{ standalone: true }"
                  (ngModelChange)="legalName.set($event)"
                ></app-input>
              } @else {
                <app-input
                  label="Nombre"
                  size="sm"
                  [maxlength]="100"
                  [required]="true"
                  [error]="firstNameError()"
                  [ngModel]="firstName()"
                  [ngModelOptions]="{ standalone: true }"
                  (ngModelChange)="firstName.set($event)"
                ></app-input>
                <app-input
                  label="Apellido"
                  size="sm"
                  [maxlength]="100"
                  [required]="true"
                  [error]="lastNameError()"
                  [ngModel]="lastName()"
                  [ngModelOptions]="{ standalone: true }"
                  (ngModelChange)="lastName.set($event)"
                ></app-input>
              }
              <app-input
                label="Correo"
                type="email"
                size="sm"
                [required]="true"
                [error]="emailError()"
                [ngModel]="email()"
                [ngModelOptions]="{ standalone: true }"
                (ngModelChange)="email.set($event)"
              ></app-input>
              <app-input
                label="Teléfono"
                type="tel"
                size="sm"
                [error]="phoneError()"
                [ngModel]="phone()"
                [ngModelOptions]="{ standalone: true }"
                (ngModelChange)="phone.set($event)"
              ></app-input>
              <div class="mt-1 flex justify-end gap-2">
                <app-button variant="outline" size="sm" (clicked)="cancelContactEdit()">Cancelar</app-button>
                <app-button
                  variant="primary"
                  size="sm"
                  [loading]="store.customerSaving()"
                  [disabled]="contactInvalid() || store.customerSaving()"
                  (clicked)="saveContact()"
                >
                  Guardar
                </app-button>
              </div>
            </form>
          } @else {
            <dl class="flex flex-col gap-2 text-sm">
              <div class="flex flex-col">
                <dt class="text-xs text-text-secondary">{{ isJuridica() ? 'Razón social' : 'Nombre' }}</dt>
                <dd class="font-medium text-text-primary">{{ store.displayName() }}</dd>
              </div>
              <div class="flex flex-col">
                <dt class="text-xs text-text-secondary">Correo</dt>
                <dd class="break-words font-medium text-text-primary">{{ customer.email || '—' }}</dd>
              </div>
              <div class="flex flex-col">
                <dt class="text-xs text-text-secondary">Teléfono</dt>
                <dd class="font-medium text-text-primary">{{ customer.phone || '—' }}</dd>
              </div>
            </dl>
          }
        </app-customer-profile-side-group>

        <!-- Datos fiscales y facturación -->
        <app-customer-profile-side-group
          title="Datos fiscales y facturación"
          icon="file-text"
          [expanded]="!collapsedByDefault()"
        >
          @if (store.canUpdate()) {
            <button
              slot="actions"
              type="button"
              [class]="editButton"
              aria-label="Editar datos fiscales"
              (click)="fiscalModalOpen.set(true)"
            >
              <app-icon name="pencil" [size]="14"></app-icon>
            </button>
          }
          <dl class="flex flex-col gap-2 text-sm">
            <div class="flex flex-col">
              <dt class="text-xs text-text-secondary">Documento</dt>
              <dd class="font-medium text-text-primary">{{ documentLine() }}</dd>
            </div>
            <div class="flex flex-col">
              <dt class="text-xs text-text-secondary">Régimen tributario</dt>
              <dd class="font-medium text-text-primary">{{ taxRegimeLabel() }}</dd>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div class="flex flex-col">
                <dt class="text-xs text-text-secondary">Código CIIU</dt>
                <dd class="font-medium text-text-primary">{{ customer.ciiu_code || '—' }}</dd>
              </div>
              <div class="flex flex-col">
                <dt class="text-xs text-text-secondary">Agente retenedor</dt>
                <dd class="font-medium text-text-primary">{{ customer.is_withholding_agent ? 'Sí' : 'No' }}</dd>
              </div>
            </div>
            @if (customer.fiscal_responsibilities?.length) {
              <div class="flex flex-col gap-1">
                <dt class="text-xs text-text-secondary">Responsabilidades fiscales</dt>
                <dd class="flex flex-wrap gap-1">
                  @for (code of customer.fiscal_responsibilities; track code) {
                    <app-badge variant="neutral" size="xs" [attr.title]="fiscalLabel(code)">{{ code }}</app-badge>
                  }
                </dd>
              </div>
            }
            <div class="flex flex-col">
              <dt class="text-xs text-text-secondary">Dirección de facturación</dt>
              <dd class="font-medium text-text-primary">{{ billingLine() }}</dd>
            </div>
          </dl>
        </app-customer-profile-side-group>

        <!-- Direcciones -->
        <app-customer-profile-side-group title="Direcciones" icon="map-pin" [expanded]="!collapsedByDefault()">
          @if (store.canUpdate()) {
            <app-button slot="actions" variant="outline" size="xsm" (clicked)="locationsModalOpen.set(true)">
              Gestionar
            </app-button>
          }
          @for (address of customer.addresses ?? []; track address.id) {
            <div class="mb-2 flex flex-col gap-0.5 border-b border-border pb-2 text-sm last:mb-0 last:border-b-0 last:pb-0">
              <div class="flex flex-wrap items-center gap-1">
                <span class="font-semibold text-text-primary">{{ address.label || 'Dirección' }}</span>
                @if (address.is_primary) {
                  <app-badge variant="primary" size="xs">Principal</app-badge>
                }
              </div>
              <span class="text-text-primary">
                {{ address.address_line1 }}{{ address.address_line2 ? ', ' + address.address_line2 : '' }}
              </span>
              <span class="text-xs text-text-secondary">{{ cityLine(address) }}</span>
            </div>
          } @empty {
            <p class="text-sm text-text-secondary">Sin direcciones registradas.</p>
          }
        </app-customer-profile-side-group>

        <!-- Preferencias y permisos de contacto -->
        <app-customer-profile-side-group
          title="Preferencias y permisos de contacto"
          icon="shield-check"
          [expanded]="!collapsedByDefault()"
        >
          @if (store.profile(); as p) {
            <div class="flex flex-col gap-2">
              @for (channel of consentChannels; track channel.key) {
                <app-selector
                  size="sm"
                  [label]="channel.label"
                  [options]="consentOptions"
                  [disabled]="!store.canUpdate() || store.saving()"
                  [value]="consentModel()[channel.key]"
                  (valueChange)="onConsent(channel.key, $event)"
                ></app-selector>
              }
              @if (p.consents.updated_at) {
                <p class="text-xs text-text-secondary">Actualizado: {{ consentDate(p.consents.updated_at) }}</p>
              }
              @if (p.consents.source) {
                <p class="text-xs text-text-secondary" data-testid="consent-source">
                  Último cambio: {{ consentSourceLabel(p.consents.source) }}
                </p>
              }
              <button
                type="button"
                class="self-start text-xs font-semibold text-primary hover:underline"
                data-testid="consent-history-toggle"
                [attr.aria-expanded]="historyOpen()"
                (click)="toggleHistory()"
              >
                {{ historyOpen() ? 'Ocultar historial de permisos' : 'Ver historial de permisos' }}
              </button>
              @if (historyOpen()) {
                <div class="flex flex-col gap-2" data-testid="consent-history">
                  <span class="text-xs font-semibold text-text-secondary">Historial de permisos</span>
                  @if (historyLoading()) {
                    <span class="text-xs text-text-secondary">Cargando…</span>
                  } @else if (historyError()) {
                    <span class="text-xs text-error">{{ historyError() }}</span>
                  } @else if (history().length === 0) {
                    <span class="text-xs text-text-secondary">Aún no hay cambios registrados.</span>
                  } @else {
                    <ul class="flex flex-col gap-2">
                      @for (event of history(); track event.id) {
                        <li class="rounded-xl border border-border p-2 text-xs text-text-primary">
                          <span class="font-semibold">{{ consentKindLabel(event.consent) }}:</span>
                          {{ consentValueLabel(event.previous_value) }} → {{ consentValueLabel(event.new_value) }}
                          <span class="block text-text-secondary">
                            {{ consentSourceLabel(event.source) }} · {{ consentActor(event) }} ·
                            {{ consentDate(event.created_at) }}
                          </span>
                        </li>
                      }
                    </ul>
                  }
                </div>
              }
            </div>
          } @else {
            <p class="text-sm text-text-secondary">Sin información de contacto.</p>
          }
        </app-customer-profile-side-group>

        <!-- Segmentos -->
        <app-customer-profile-side-group title="Segmentos" icon="users" [expanded]="!collapsedByDefault()">
          <div class="flex flex-wrap gap-1.5">
            @for (segment of store.memberships()?.segments ?? []; track segment.id) {
              <span [class]="segmentChip" [attr.title]="segment.via === 'manual' ? 'Agregado a mano' : 'Por reglas'">
                <app-icon [name]="segment.via === 'manual' ? 'users' : 'sparkles'" [size]="12"></app-icon>
                <span class="truncate">{{ segment.name }}</span>
                @if (store.canUpdate() && segment.via === 'manual') {
                  <button
                    type="button"
                    class="rounded-full p-0.5 hover:bg-primary/15"
                    [attr.aria-label]="'Quitar del segmento ' + segment.name"
                    [disabled]="store.segmentSaving()"
                    (click)="store.removeFromSegment(segment.id)"
                  >
                    <app-icon name="x" [size]="12"></app-icon>
                  </button>
                }
              </span>
            } @empty {
              <p class="text-sm text-text-secondary">No está en ningún segmento.</p>
            }
          </div>
          @if (store.canUpdate()) {
            <div class="mt-3 flex flex-col gap-2 border-t border-border pt-3">
              <app-selector
                size="sm"
                label="Agregar a un segmento"
                placeholder="Elige un segmento"
                [options]="availableSegmentOptions()"
                [disabled]="store.segmentSaving() || !availableSegmentOptions().length"
                [value]="segmentPick() ?? ''"
                (valueChange)="segmentPick.set($event ? +$event : null)"
              ></app-selector>
              <app-button
                variant="outline"
                size="sm"
                [disabled]="!segmentPick()"
                [loading]="store.segmentSaving()"
                (clicked)="addPickedSegment()"
              >
                Agregar
              </app-button>
              @if (store.canManageSegments()) {
                <app-input
                  size="sm"
                  label="Crear segmento"
                  placeholder="Nombre del segmento nuevo"
                  [maxlength]="120"
                  [ngModel]="newSegment()"
                  [ngModelOptions]="{ standalone: true }"
                  (ngModelChange)="newSegment.set($event)"
                  (keydown.enter)="createSegment()"
                ></app-input>
                <app-button
                  variant="outline"
                  size="sm"
                  [disabled]="!newSegment().trim()"
                  [loading]="store.segmentSaving()"
                  (clicked)="createSegment()"
                >
                  Crear y agregar
                </app-button>
              }
            </div>
          }
        </app-customer-profile-side-group>

        <!-- Responsable -->
        <app-customer-profile-side-group title="Responsable" icon="user-check" [expanded]="!collapsedByDefault()">
          @if (store.canAssign()) {
            <app-store-user-select
              placeholder="Sin asignar"
              lookupMode="staff"
              [disabled]="store.saving()"
              [value]="ownerModel()"
              [valueLabel]="store.ownerName() || null"
              (valueChange)="onOwner($event)"
            ></app-store-user-select>
          } @else {
            <span class="text-sm text-text-primary">{{ store.ownerName() || 'Sin asignar' }}</span>
          }
        </app-customer-profile-side-group>

        <!-- Origen del cliente -->
        <app-customer-profile-side-group title="Origen del cliente" icon="megaphone" [expanded]="!collapsedByDefault()">
          <div class="flex flex-col gap-2">
            <app-selector
              size="sm"
              label="Origen"
              placeholder="Sin origen"
              [options]="sourceOptions"
              [disabled]="!store.canUpdate() || store.saving()"
              [value]="sourceModel()"
              (valueChange)="onSource($event)"
            ></app-selector>
            @if (store.profile()?.ad_origin; as ad) {
              <div class="flex flex-col gap-1 text-xs text-text-secondary">
                <span
                  class="inline-flex w-fit max-w-full items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 font-semibold text-primary-on-tint"
                >
                  <app-icon name="megaphone" [size]="12"></app-icon>
                  <span class="truncate">Llegó por el anuncio {{ adName(ad) }}</span>
                </span>
                @if (ad.campaign_name) {
                  <span>Campaña: {{ ad.campaign_name }}</span>
                }
                @if (adDate(ad.at); as when) {
                  <span>{{ when }}</span>
                }
                @if (adUrl(ad.source_url); as url) {
                  <a class="font-semibold text-primary hover:underline" [href]="url" target="_blank" rel="noopener noreferrer">
                    Ver anuncio
                  </a>
                }
              </div>
            }
            <div class="flex flex-col border-t border-border pt-2 text-sm">
              <span class="text-xs text-text-secondary">Cliente desde</span>
              <span class="font-medium text-text-primary">{{ customerSince() }}</span>
            </div>
          </div>
        </app-customer-profile-side-group>

        <!-- Ficha de datos -->
        <app-customer-profile-side-group title="Ficha de datos" icon="clipboard-list" [(expanded)]="sheetExpanded">
          @if (sheetExpanded()) {
            <app-customer-data-sheet
              [customerId]="customer.id"
              [editable]="store.canUpdate()"
              [compact]="true"
            ></app-customer-data-sheet>
          }
        </app-customer-profile-side-group>
      </div>

      @if (fiscalModalOpen()) {
        <app-customer-modal
          [isOpen]="true"
          [customer]="customer"
          [loading]="store.customerSaving()"
          [showPriceTier]="true"
          (closed)="fiscalModalOpen.set(false)"
          (isOpenChange)="fiscalModalOpen.set($event)"
          (save)="saveFiscal($event)"
        ></app-customer-modal>
      }

      <app-modal
        [isOpen]="locationsModalOpen()"
        (isOpenChange)="locationsModalOpen.set($event)"
        (cancel)="locationsModalOpen.set(false)"
        size="md"
        title="Direcciones del cliente"
      >
        @if (locationsModalOpen()) {
          <app-customer-locations [customerId]="customer.id" (changed)="store.loadCustomer()"></app-customer-locations>
        }
      </app-modal>
    }
  `,
})
export class CustomerProfileSidebarComponent {
  protected readonly store = inject(CustomerProfileStore);
  private readonly settings = inject(StoreSettingsFacade);

  /** The page passes `true` on mobile so every group starts collapsed. */
  readonly collapsedByDefault = input(false);

  protected readonly consentChannels = CONSENT_CHANNELS;
  protected readonly historyOpen = signal(false);
  protected readonly historyLoading = signal(false);
  protected readonly historyError = signal<string | null>(null);
  protected readonly history = signal<CrmConsentEvent[]>([]);
  protected readonly segmentChip = SEGMENT_CHIP;
  protected readonly editButton = EDIT_BUTTON;
  protected readonly consentOptions: SelectorOption[] = (Object.keys(CRM_CONSENT_LABELS) as CrmConsent[]).map(
    (value) => ({ value, label: CRM_CONSENT_LABELS[value] }),
  );
  protected readonly sourceOptions: SelectorOption[] = (Object.keys(CRM_SOURCE_LABELS) as CrmCustomerSource[]).map(
    (value) => ({ value, label: CRM_SOURCE_LABELS[value] }),
  );

  // Contact inline edit
  protected readonly editingContact = signal(false);
  /** Starts collapsed on mobile; editing always opens it. */
  protected readonly contactExpanded = linkedSignal(() => !this.collapsedByDefault());
  protected readonly firstName = signal('');
  protected readonly lastName = signal('');
  protected readonly legalName = signal('');
  protected readonly email = signal('');
  protected readonly phone = signal('');

  // Modals and local UI state
  protected readonly fiscalModalOpen = signal(false);
  protected readonly locationsModalOpen = signal(false);
  protected readonly sheetExpanded = signal(false);
  protected readonly segmentPick = signal<number | null>(null);
  protected readonly newSegment = signal('');

  /**
   * Values shown by the selectors. They follow the stored profile and are
   * reset to it after every change, so a rejected change (the profile comes
   * back the same) never stays on screen as if saved (r2 H5; same pattern as
   * the stage of the header).
   */
  protected readonly consentModel = linkedSignal(() => this.storedConsents());
  protected readonly ownerModel = linkedSignal<number | null>(() => this.storedOwner());
  protected readonly sourceModel = linkedSignal<string>(() => this.storedSource());

  protected readonly isJuridica = computed(() => this.store.customer()?.person_type === 'JURIDICA');
  protected readonly emailError = computed(() => {
    const value = this.email().trim();
    if (!value) return 'El correo es obligatorio';
    return EMAIL_PATTERN.test(value) ? '' : 'Correo no válido';
  });
  // Same rules as the customer modal: names >= 2 chars, phone >= 7 when present and
  // limited to the backend phone pattern.
  protected readonly firstNameError = computed(() => this.nameError(this.firstName()));
  protected readonly lastNameError = computed(() => this.nameError(this.lastName()));
  protected readonly legalNameError = computed(() =>
    this.legalName().trim() ? '' : 'La razón social es obligatoria',
  );
  protected readonly phoneError = computed(() => {
    const value = this.phone().trim();
    if (!value) return '';
    if (!PHONE_PATTERN.test(value)) return 'El teléfono solo puede contener números y los símbolos + # * ( ) -';
    return value.length < 7 ? 'El teléfono debe tener al menos 7 caracteres' : '';
  });
  protected readonly contactInvalid = computed(
    () =>
      !!this.emailError() ||
      !!this.phoneError() ||
      (this.isJuridica()
        ? !!this.legalNameError()
        : !!this.firstNameError() || !!this.lastNameError()),
  );
  protected readonly taxRegimeLabel = computed(() => getTaxRegimeLabel(this.store.customer()?.tax_regime));
  protected readonly documentLine = computed(() => {
    const c = this.store.customer();
    if (!c?.document_number) return '—';
    const type = c.document_type ? getDocumentTypeLabel(c.document_type) : '';
    const dv = c.verification_digit ? `-${c.verification_digit}` : '';
    return `${type} ${c.document_number}${dv}`.trim();
  });
  protected readonly billingLine = computed(() => {
    const a = this.store.customer()?.billing_address;
    if (!a) return '—';
    const line = [a.address_line1, a.city, a.state_province].filter(Boolean).join(', ');
    return line || '—';
  });
  protected readonly customerSince = computed(() => {
    const created = this.store.customer()?.created_at;
    return created ? formatDateOnlyUTC(created) : '—';
  });
  protected readonly availableSegmentOptions = computed<SelectorOption[]>(() => {
    const current = new Set((this.store.memberships()?.segments ?? []).map((segment) => segment.id));
    return this.store
      .segmentCatalog()
      .filter((segment) => !current.has(segment.id))
      .map((segment) => ({
        value: segment.id,
        label: segment.is_dynamic ? segment.name : `${segment.name} (manual)`,
      }));
  });

  constructor() {
    // Leave the contact form when the profile moves to another customer.
    // Another customer: nothing picked or opened for the previous one
    // survives (r2 H9). «Agregar» must never add the new customer to the
    // segment picked for the previous one.
    effect(() => {
      this.store.customerId();
      untracked(() => {
        this.editingContact.set(false);
        this.fiscalModalOpen.set(false);
        this.locationsModalOpen.set(false);
        this.segmentPick.set(null);
        this.newSegment.set('');
        this.historyOpen.set(false);
        this.history.set([]);
        this.historyError.set(null);
      });
    });
  }

  protected fiscalLabel(code: string): string {
    return getFiscalResponsibilityLabel(code);
  }

  protected cityLine(address: { city?: string | null; state_province?: string | null; country_code?: string | null }): string {
    const place = [address.city, address.state_province].filter(Boolean).join(', ');
    return [place, address.country_code].filter(Boolean).join(' · ');
  }

  protected adName(ad: CrmAdOrigin): string {
    return adLabel(ad);
  }

  protected adDate(iso: string | null): string {
    return iso ? formatStoreDateTime(iso, this.settings.timezone(), CRM_SHORT_DATE_TIME) : '';
  }

  protected adUrl(url: string | null | undefined): string | null {
    return safeAdUrl(url);
  }

  protected consentDate(iso: string): string {
    return formatStoreDateTime(iso, this.settings.timezone());
  }

  private nameError(raw: string): string {
    const value = raw.trim();
    if (!value) return 'Este campo es obligatorio';
    return value.length < 2 ? 'Debe tener al menos 2 caracteres' : '';
  }

  protected startContactEdit(): void {
    const c = this.store.customer();
    if (!c) return;
    this.firstName.set(c.first_name ?? '');
    this.lastName.set(c.last_name ?? '');
    this.legalName.set(c.legal_name ?? '');
    this.email.set(c.email ?? '');
    this.phone.set(c.phone ?? '');
    this.contactExpanded.set(true);
    this.editingContact.set(true);
  }

  protected cancelContactEdit(): void {
    this.editingContact.set(false);
  }

  protected async saveContact(): Promise<void> {
    const c = this.store.customer();
    if (!c || this.contactInvalid()) return;
    const changes: UpdateCustomerRequest = {};
    if (this.isJuridica()) {
      if (this.legalName().trim() !== (c.legal_name ?? '')) changes.legal_name = this.legalName().trim();
    } else {
      if (this.firstName().trim() !== (c.first_name ?? '')) changes.first_name = this.firstName().trim();
      if (this.lastName().trim() !== (c.last_name ?? '')) changes.last_name = this.lastName().trim();
    }
    if (this.email().trim() !== (c.email ?? '')) changes.email = this.email().trim();
    if (this.phone().trim() !== (c.phone ?? '')) changes.phone = this.phone().trim();
    if (!Object.keys(changes).length) {
      this.editingContact.set(false);
      return;
    }
    if (await this.store.updateCustomer(changes)) this.editingContact.set(false);
  }

  protected async saveFiscal(payload: CreateCustomerRequest): Promise<void> {
    if (await this.store.updateCustomer(payload)) this.fiscalModalOpen.set(false);
  }

  protected async onConsent(channel: CrmConsentKind, value: string | number | null): Promise<void> {
    this.consentModel.update((current) => ({ ...current, [channel]: value as CrmConsent }));
    await this.store.setConsent(channel, value as CrmConsent);
    this.consentModel.set(this.storedConsents());
    if (this.historyOpen()) void this.loadHistory();
  }

  protected consentKindLabel(kind: string): string {
    return CONSENT_KIND_LABELS[kind] ?? kind;
  }

  protected consentSourceLabel(source: string): string {
    return CONSENT_SOURCE_LABELS[source] ?? source;
  }

  protected consentValueLabel(value: CrmConsent | null): string {
    return value ? CRM_CONSENT_LABELS[value] : 'Sin registro';
  }

  protected consentActor(event: CrmConsentEvent): string {
    return event.actor ? personName(event.actor) || 'Alguien del equipo' : 'El cliente';
  }

  protected toggleHistory(): void {
    const open = !this.historyOpen();
    this.historyOpen.set(open);
    if (open) void this.loadHistory();
  }

  private async loadHistory(): Promise<void> {
    this.historyLoading.set(true);
    this.historyError.set(null);
    try {
      this.history.set(await this.store.consentHistory());
    } catch (error) {
      this.history.set([]);
      this.historyError.set(parseApiError(error).userMessage);
    } finally {
      this.historyLoading.set(false);
    }
  }

  protected async onOwner(ownerId: number | null): Promise<void> {
    this.ownerModel.set(ownerId);
    await this.store.setOwner(ownerId);
    this.ownerModel.set(this.storedOwner());
  }

  protected async onSource(value: string | number | null): Promise<void> {
    this.sourceModel.set(String(value ?? ''));
    await this.store.patch({ source: (value || null) as CrmCustomerSource | null });
    this.sourceModel.set(this.storedSource());
  }

  private storedConsents(): Record<CrmConsentKind, CrmConsent | null> {
    const consents = this.store.profile()?.consents;
    return {
      whatsapp: consents?.whatsapp ?? null,
      sms: consents?.sms ?? null,
      email: consents?.email ?? null,
      ai_ads: consents?.ai_ads ?? null,
    };
  }

  private storedOwner(): number | null {
    return this.store.profile()?.owner?.id ?? null;
  }

  private storedSource(): string {
    return this.store.profile()?.source ?? '';
  }

  protected async addPickedSegment(): Promise<void> {
    const id = this.segmentPick();
    if (!id) return;
    if (await this.store.addToSegment(id)) this.segmentPick.set(null);
  }

  protected async createSegment(): Promise<void> {
    const name = this.newSegment().trim();
    if (!name) return;
    if (await this.store.createSegment(name)) this.newSegment.set('');
  }
}
