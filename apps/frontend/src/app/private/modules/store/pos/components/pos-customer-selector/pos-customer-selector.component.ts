import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { Observable, of, startWith } from 'rxjs';
import { catchError, map, switchMap } from 'rxjs/operators';

import {
  ButtonComponent,
  DocumentIdentityFieldsComponent,
  DocumentIdentityValue,
  EMPTY_DOCUMENT_IDENTITY,
  IconComponent,
  InputComponent,
  InputsearchComponent,
  SettingToggleComponent,
  ToastService,
} from '../../../../../../shared/components';
import {
  AddressFormFieldsComponent,
  type AddressPayload,
  type LockedLocation,
} from '../../../../../../shared/components/address-form-fields/address-form-fields.component';
import {
  CustomersService,
  type CustomerAddressPayload,
} from '../../../customers/services/customers.service';
import {
  MARKETING_CONSENT_COPY,
  MARKETING_CONSENT_DEFAULT,
} from '../../../../../../shared/constants/marketing-consent.constants';
import { computeDocumentFormatHint } from '../../utils/document-format-hint.util';
import { computePhoneFormatHint } from '../../utils/phone-format-hint.util';
import { customerDisplayName } from '../../../../../../shared/utils/customer-display-name.util';
import {
  buildCustomerEstablishmentRows,
  customerFromEstablishmentRow,
  CustomerEstablishmentRow,
  establishmentSummary,
  EstablishmentLike,
  hasEstablishmentRows,
  MAX_ESTABLISHMENT_ROWS,
  preferredEstablishment,
} from '../../../../../../shared/utils/customer-establishment-rows.util';
import {
  extractFormIdentifiers,
  RawCustomerResolveForm,
  shouldShortCircuitResolve,
} from '../../utils/customer-resolve-guard.util';
import { PosCustomerService } from '../../services/pos-customer.service';
import {
  CreatePosCustomerRequest,
  PosCustomer,
  PosCustomerAddress,
} from '../../models/customer.model';

/**
 * Vistas internas del selector. QUI-723 eliminated the 'create' drill-in:
 * search + create became a single unified flow where the cashier types data
 * and the host's "Siguiente" calls `resolveIfNeeded()` to find-or-create.
 */
export type CustomerSelectorView = 'overview' | 'search';

/**
 * Selector de cliente reutilizable para flujos POS (pago, crear-orden, envío).
 *
 * QUI-723 — Vista unificada: ya no hay drill-in separado para "Crear cliente".
 * El cajero tipea email / cédula / nombre en el formulario del sub-step
 * "BUSCAR CLIENTE" y el botón "Siguiente" del anfitrión dispara
 * `resolveIfNeeded()`, que hace find-or-create en backend en un solo paso.
 *
 * Zoneless + Signals: todo el estado leído por el template es signal-based.
 */
@Component({
  selector: 'app-pos-customer-selector',
  standalone: true,
  imports: [
    NgTemplateOutlet,
    ReactiveFormsModule,
    AddressFormFieldsComponent,
    ButtonComponent,
    DocumentIdentityFieldsComponent,
    IconComponent,
    InputComponent,
    InputsearchComponent,
    SettingToggleComponent,
  ],
  templateUrl: './pos-customer-selector.component.html',
  styleUrl: './pos-customer-selector.component.scss',
})
export class PosCustomerSelectorComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly fb = inject(FormBuilder);
  private readonly customerService = inject(PosCustomerService);
  /** Solo se usa al guardar la dirección de un cliente nuevo de domicilio. */
  private readonly injector = inject(Injector);
  private readonly toastService = inject(ToastService);

  // ── Inputs ──────────────────────────────────────────────────────────
  readonly selectedCustomer = input<PosCustomer | null>(null);
  readonly allowAnonymous = input<boolean>(false);
  readonly searchLimit = input<number>(10);
  readonly compact = input<boolean>(true);
  readonly initialView = input<CustomerSelectorView>('overview');
  /**
   * When true, the 'search' view pre-shows the top customers (by order volume)
   * while the query is empty, and — on first render with no customer already
   * selected — the selector opens directly on the search view. Gated so other
   * hosts (open-table / assign-customer modals) keep the default overview.
   */
  readonly showTopSuggestions = input<boolean>(false);
  /**
   * Paso 9 — «Facturar a nombre de»: colapsa la vista a los 5 campos mínimos
   * para facturación nominativa (documento, nombres, apellidos, email) y
   * oculta buscador, sugeridos, tabs y teléfono. El anfitrión (checkout
   * shell) monta el selector con este flag desde la opción "Venta Anónima"
   * en vez de mandar al cajero por el flujo completo "Con Cliente".
   */
  readonly minimalInvoiceMode = input<boolean>(false);
  /**
   * Incidente Óptica Panorama SAS — cuando la venta va a facturación
   * electrónica (DIAN), un `document_conflict` del resolve (el documento
   * tecleado no coincide con el que ya tiene guardado la ficha matcheada
   * por email/nombre — ver `customers.service.ts findOrCreateByEmailOrDocument`,
   * líneas ~590-611, backend fuera de este scope, solo lectura) NO puede
   * pasar en silencio: bloquea el avance en vez de facturar con la
   * identidad equivocada. Fuera de facturación electrónica el conflicto
   * sigue siendo no bloqueante (comportamiento previo).
   *
   * Default `false` a propósito: el host debe pasar explícitamente esta
   * bandera (p.ej. `settingsFacade.checkout()?.require_customer_data` en
   * `pos-checkout-shell`, que ya es el flag documentado como "gobierna
   * electronic invoicing" — ver comentario en ese archivo, fuera de mi
   * scope) para activar el bloqueo; sin wiring del host, el gate queda
   * inactivo y el comportamiento no cambia.
   */
  readonly requiresElectronicInvoicing = input<boolean>(false);
  /**
   * Venta: un cliente con 2+ establecimientos (direcciones de envío con
   * sede) se lista como una línea por establecimiento y, al elegir una, el
   * cliente se emite con `preferred_address_id` para que el paso de envío la
   * preseleccione. Opt-in: hospitalidad/mesas siguen con una línea por cliente.
   */
  readonly splitByEstablishment = input<boolean>(false);
  /**
   * ADENDA 6 — Enter en el buscador elige la línea resaltada y ↑/↓ la mueven.
   * Solo el checkout del POS lo enciende (venta y pedido programado); el resto
   * de usos y la edición de orden del POS (deprecada, ADENDA-3 §9) conservan
   * la conducta previa: Enter solo busca.
   */
  readonly enterPicksHighlighted = input<boolean>(false);

  // ── Outputs ─────────────────────────────────────────────────────────
  /**
   * Hotfix pos-cliente (Rafael, 2026-12-20): la venta es a domicilio. El
   * formulario de crear cliente ofrece la dirección de entrega (opcional): al
   * guardar se crea el cliente, se guarda su dirección y sale con ella como
   * `preferred_address_id`, así el envío la toma sin otro paso.
   */
  readonly deliveryAddress = input<boolean>(false);
  /** Único municipio que cubre la tienda: la ciudad llega prellenada. */
  readonly deliveryLockedLocation = input<LockedLocation | null>(null);
  /** Solo un método por distancia ubica la dirección (y muestra el mapa). */
  readonly deliveryRequiresLocation = input<boolean>(true);
  readonly customerSelected = output<PosCustomer>();
  readonly customerCleared = output<void>();
  /**
   * «Volver» del buscador. El checkout del POS lo usa para cerrar el buscador
   * abierto desde «Editar» y conservar el cliente que ya estaba; los demás
   * anfitriones no lo escuchan y siguen volviendo a la vista resumen.
   */
  readonly searchDismissed = output<void>();

  // ── View-state machine ──────────────────────────────────────────────
  readonly view = signal<CustomerSelectorView>('overview');
  /**
   * Segmented mode inside the `search` view — separates the two user intents
   * without stacking them on a shared scroll. `search` = compressed 3-item
   * lookup; `create` = isolated creation form that advances via wizard.
   */
  readonly activeTab = signal<'search' | 'create'>('search');

  // ── Internal signals ────────────────────────────────────────────────
  readonly results = signal<PosCustomer[]>([]);
  readonly isSearching = signal(false);
  readonly searchPerformed = signal(false);
  /** QUI-723: in-flight flag while the unified resolveCustomer call runs. */
  readonly resolving = signal(false);
  /** Texto tipeado actual (para que Enter dispare búsqueda inmediata). */
  private readonly query = signal('');
  /** Última consulta efectiva (reservada para futuros prefill heurísticos). */
  readonly lastQuery = signal('');
  /**
   * `true` mientras el último `resolveCustomer()` respondió `document_conflict`
   * bajo facturación electrónica y el avance quedó bloqueado — ver
   * `requiresElectronicInvoicing`. Se limpia al editar el formulario o al
   * salir del paso de creación.
   */
  readonly documentConflict = signal(false);

  // ── Hotfix pos-cliente · dirección de entrega al crear ─────────────
  /** Último valor del formulario de dirección (null = sin tocar). */
  readonly deliveryDraft = signal<AddressPayload | null>(null);
  readonly deliveryDraftValid = signal(false);
  readonly showDeliveryErrors = signal(false);
  /** Barrio o referencia → `address_line2` de la dirección. */
  readonly deliveryRefForm = this.fb.nonNullable.group({ reference: [''] });
  /** El cajero escribió una dirección: ya no es «sin dirección». */
  readonly deliveryTyped = computed(() => !!this.deliveryDraft()?.address_line1?.trim());
  /** Se remonta el formulario de dirección para dejarlo en blanco tras guardar. */
  readonly deliveryFormKey = signal(0);

  // ── Top-suggestions (clientes más frecuentes) ───────────────────────
  /** Top-3 clientes por volumen de órdenes (carga on-init si showTopSuggestions). */
  readonly topCustomers = signal<PosCustomer[]>([]);
  readonly loadingTop = signal(false);
  /** Guard one-shot para la inicialización de vista + carga de top-3. */
  private topInitialized = false;

  /**
   * Muestra el bloque de sugeridos: pedido explícitamente, buscador vacío
   * (query < 2 chars) y sin una búsqueda en curso. Cuando el operador escribe
   * (≥2 chars) los resultados de búsqueda reemplazan a los sugeridos.
   */
  readonly showingSuggestions = computed(
    () =>
      this.showTopSuggestions() &&
      this.query().trim().length < 2 &&
      !this.isSearching(),
  );

  /** Compressed slices — enforce 3-item MAX without scroll. */
  readonly topCustomersSlice = computed(() => this.topCustomers().slice(0, 3));
  readonly resultsSlice = computed(() => this.results().slice(0, 3));

  /**
   * Líneas visibles del listado. Sin establecimientos divididos: exactamente
   * los mismos 3 clientes de siempre. Con alguna sede dividida el tope sube a
   * {@link MAX_ESTABLISHMENT_ROWS} líneas (el resto se alcanza escribiendo el
   * nombre de la sede: el backend también busca por ella).
   */
  readonly resultRows = computed(() =>
    this.visibleRows(this.results(), this.lastQuery()),
  );
  readonly topCustomerRows = computed(() =>
    this.visibleRows(this.topCustomersSlice(), ''),
  );
  readonly resultsOverflow = computed(() => {
    if (!this.splitByEstablishment()) {
      return Math.max(0, this.results().length - this.resultsSlice().length);
    }
    const total = buildCustomerEstablishmentRows(
      this.results(),
      this.lastQuery(),
    ).length;
    return Math.max(0, total - this.resultRows().length);
  });

  // ── pos-envio-flujo · ADENDA 6: teclado del buscador ─────────────────
  /** Líneas a la vista que Enter y ↑/↓ recorren (resultados o frecuentes). */
  readonly keyboardRows = computed<CustomerEstablishmentRow<PosCustomer>[]>(() => {
    if (this.showingSuggestions()) return this.topCustomerRows();
    if (this.isSearching()) return [];
    return this.resultRows();
  });
  /**
   * Línea resaltada (-1 = ninguna). Los resultados de una búsqueda llegan con
   * la primera resaltada; los frecuentes solo se resaltan con las flechas,
   * para que un Enter en el buscador vacío no elija a nadie por defecto.
   */
  readonly highlightIndex = signal<number>(-1);
  readonly highlightedKey = computed<string | null>(
    () => this.enterPicksHighlighted() ? this.keyboardRows()[this.highlightIndex()]?.key ?? null : null,
  );

  /** Sede elegida en el buscador para el cliente seleccionado (tarjeta resumen). */
  readonly selectedEstablishment = computed(() =>
    this.splitByEstablishment()
      ? preferredEstablishment(this.selectedCustomer())
      : null,
  );

  /**
   * QUI-723 — Real-time hint for the document number input.
   *
   * Surfaces three things as the cashier types (dev lead's audio):
   *   1. How many digits they've entered.
   *   2. How many are still missing (or how many are over the max).
   *   3. The full min–max range for the selected document type.
   *
   * Three visual states:
   *   - Empty input            → null (no hint).
   *   - Below min or above max → "info" tone with shortfall / overflow.
   *   - Inside the range       → "ok" tone confirming the count is valid.
   *
   * Pure info: the submit gate `canResolve()` does NOT block on this.
   * Format-tolerant backend (ResolveCustomerDto) still accepts the input
   * even when it sits outside the standard range — the hint is purely a
   * cashier-side aid, matching the lead's "un mismo paso" intent.
   *
   * The pure logic lives in `utils/document-format-hint.util.ts` so it
   * can be unit-tested without TestBed.
   */
  readonly documentFormatHint = computed(() => {
    const v = this.formValues() as {
      documentIdentity?: DocumentIdentityValue | null;
    };
    return computeDocumentFormatHint(
      v?.documentIdentity?.documentType ?? null,
      v?.documentIdentity?.documentNumber ?? null,
    );
  });

  /**
   * QUI-723 — Live counter for the phone input. Dev lead's spec:
   * "el número de teléfono son 10" — Colombian mobile numbers are
   * exactly 10 digits, no country prefix. Pure info — does NOT block
   * submit. Backend `CreateCustomerDto.phone` enforces exactly 10
   * digits on creation; the resolve endpoint stays lenient so the
   * cashier can find legacy customers with any format.
   */
  readonly phoneFormatHint = computed(() => {
    const v = this.formValues() as { phone?: string | null };
    return computePhoneFormatHint(v?.phone ?? null);
  });

  // ── Form ────────────────────────────────────────────────────────────
  // QUI-723 — All fields are optional: the cashier may submit the form with
  // just an email, just a document, or both. The backend resolves the match
  // priority (email first, then exact document) and creates a new row only
  // when no match is found. `canResolve` enforces "at least one identifier".
  readonly form: FormGroup = this.fb.group({
    email: ['', [Validators.email]],
    firstName: [''],
    lastName: [''],
    phone: [''],
    // Paso 9 — control único (CVA `app-document-identity-fields`) en vez de
    // los dos controles sueltos `documentType`/`documentNumber` que tenía
    // esta pantalla antes de extraer el par compartido.
    documentIdentity: [{ ...EMPTY_DOCUMENT_IDENTITY }],
    // QUI-1217 — permisos del cliente (decisión 6). Solo viajan si el cajero
    // los cambia; `reset()` los devuelve al valor por defecto (nonNullable).
    contact_consent: this.fb.nonNullable.control(MARKETING_CONSENT_DEFAULT),
    smart_ads_consent: this.fb.nonNullable.control(MARKETING_CONSENT_DEFAULT),
  });

  readonly consentCopy = MARKETING_CONSENT_COPY;

  /** Estado de validez del form como signal (Zoneless-safe). */
  private readonly formStatus = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );

  /**
   * QUI-737/734 (B.4) — bridge reactivo del `form.value`. Leer `form.value`
   * directo dentro de un `computed()` lo congela (no es una señal): los hints
   * `documentFormatHint`/`phoneFormatHint` y `canResolve` se recalculaban solo
   * con el estado inicial. Este `valueChanges` bridged hace que cualquier
   * tecleo re-renderice el computed.
   */
  private readonly formValues = toSignal(
    this.form.valueChanges.pipe(startWith(this.form.value)),
    { initialValue: this.form.value },
  );

  /**
   * Submit gate: form is submittable when the cashier provided at least one
   * identifier — a valid email OR (document_type + document_number) OR a name
   * (QUI-734, B.4 quick-sale por nombre). Format validation is intentionally
   * non-blocking: the dev lead's spec was "un mismo paso se va todo" (one step,
   * don't add friction), so even a non-canonical document number is submitted —
   * the lookup may still find a legacy customer, and the format-hint chip
   * already warns the cashier before they hit Siguiente.
   */
  readonly canResolve = computed(() => {
    if (this.resolving()) return false;
    const v = this.formValues() as {
      email?: string | null;
      documentIdentity?: DocumentIdentityValue | null;
      firstName?: string | null;
      lastName?: string | null;
    };
    const hasEmail = !!v.email?.trim() && this.formStatus() === 'VALID';
    const hasDocument =
      !!v.documentIdentity?.documentType &&
      !!v.documentIdentity?.documentNumber?.trim();
    const hasName = !!v.firstName?.trim();
    return hasEmail || hasDocument || hasName;
  });

  constructor() {
    // One-shot: aplica la vista inicial e (si corresponde) arranca directo en
    // búsqueda con las sugerencias top-5. Un `effect` (no el constructor) porque
    // los inputs de señal se enlazan DESPUÉS de construir: leerlos aquí sí ve el
    // valor real que pasó el anfitrión. Escrituras dentro de `untracked`.
    effect(() => {
      const wantTop = this.showTopSuggestions();
      const initial = this.initialView();
      const hasCustomer = !!this.selectedCustomer();
      const minimalInvoice = this.minimalInvoiceMode();
      untracked(() => {
        if (this.topInitialized) return;
        this.topInitialized = true;
        // Paso 9 — «Facturar a nombre de»: entra directo al formulario mínimo,
        // sin pasar por 'overview' ni por el tab de búsqueda.
        if (minimalInvoice) {
          this.activeTab.set('create');
          this.view.set('search');
        } else if (initial !== 'overview') {
          this.view.set(initial);
        } else if (wantTop && !hasCustomer) {
          // Sin cliente aún → mostramos el buscador (con top-5) directamente.
          this.view.set('search');
        }
        if (wantTop && !minimalInvoice) this.loadTopCustomers();
      });
    });

    // Editar cualquier campo tras un bloqueo por document_conflict limpia el
    // aviso — el cajero ya está corrigiendo la ficha, no tiene sentido dejar
    // el mensaje viejo colgado hasta el próximo "Siguiente".
    this.form.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (this.documentConflict()) this.documentConflict.set(false);
      });
  }

  /** Carga perezosa e idempotente del top-3 comprimido (solo cuando showTopSuggestions). */
  private loadTopCustomers(): void {
    if (this.topCustomers().length > 0 || this.loadingTop()) return;
    this.loadingTop.set(true);
    this.customerService
      .topCustomers(3)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          this.topCustomers.set((list ?? []).slice(0, 3));
          this.loadingTop.set(false);
        },
        error: () => {
          this.topCustomers.set([]);
          this.loadingTop.set(false);
        },
      });
  }

  // ── Navegación ──────────────────────────────────────────────────────
  goToSearch(): void {
    // En modo factura mínima no hay tab de búsqueda: "cambiar cliente" siempre
    // vuelve al mismo formulario de 5 campos, nunca al buscador general.
    this.activeTab.set(this.minimalInvoiceMode() ? 'create' : 'search');
    this.view.set('search');
  }

  back(): void {
    this.view.set('overview');
    this.searchDismissed.emit();
  }

  setActiveTab(tab: 'search' | 'create'): void {
    this.activeTab.set(tab);
  }

  // ── Búsqueda ────────────────────────────────────────────────────────
  /** (search) debounced del inputsearch: cada pulsación filtrada. */
  onSearch(query: string): void {
    this.query.set(query);
    this.highlightIndex.set(-1);
    this.runSearch(query);
  }

  /**
   * ADENDA 6 — teclado del buscador (keydown sobre el input):
   * - Enter elige la línea resaltada si los resultados corresponden al texto
   *   escrito; si el texto cambió y la búsqueda aún no corrió, solo busca
   *   (el siguiente Enter elige). Sin resultados no hace nada: nunca salta
   *   el paso. Un Enter sostenido (`repeat`) no elige dos veces.
   * - ↑/↓ mueven el resaltado entre las líneas a la vista.
   * Los eventos atendidos llevan `preventDefault` para que el atajo de teclado
   * del checkout no los tome como «avanzar».
   */
  onSearchKeydown(event: KeyboardEvent): void {
    // Sin el atajo, Enter lo atiende `onSearchEnter` (conducta previa).
    if (!this.enterPicksHighlighted()) return;
    const rows = this.keyboardRows();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (rows.length === 0) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const current = this.highlightIndex();
      const next = current < 0 ? (step > 0 ? 0 : rows.length - 1) : current + step;
      this.highlightIndex.set(Math.min(rows.length - 1, Math.max(0, next)));
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (event.repeat) return;
    const typed = ((event.target as HTMLInputElement | null)?.value ?? this.query()).trim();
    const shownFor = this.showingSuggestions() ? '' : this.lastQuery();
    if (typed.length >= 2 && typed !== shownFor) {
      // El debounce no alcanzó a buscar lo escrito: buscar ya, sin elegir.
      this.query.set(typed);
      this.highlightIndex.set(-1);
      this.runSearch(typed);
      return;
    }
    const row = rows[this.highlightIndex()];
    if (row) this.selectRow(row);
  }

  /** (enter) del inputsearch sin el atajo de ADENDA 6: búsqueda inmediata del texto actual. */
  onSearchEnter(): void {
    if (this.enterPicksHighlighted()) return;
    this.runSearch(this.query());
  }

  onClear(): void {
    this.query.set('');
    this.highlightIndex.set(-1);
    this.results.set([]);
    this.searchPerformed.set(false);
  }

  private runSearch(rawQuery: string): void {
    const query = (rawQuery ?? '').trim();
    if (query.length < 2) {
      this.results.set([]);
      this.searchPerformed.set(false);
      this.isSearching.set(false);
      return;
    }

    this.lastQuery.set(query);
    this.isSearching.set(true);

    this.customerService
      .searchCustomers({ query, limit: this.searchLimit() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.results.set(response.data || []);
          this.searchPerformed.set(true);
          this.isSearching.set(false);
          this.highlightIndex.set(this.keyboardRows().length > 0 ? 0 : -1);
        },
        error: () => {
          this.results.set([]);
          this.searchPerformed.set(true);
          this.isSearching.set(false);
          this.toastService.error('Error al buscar clientes');
        },
      });
  }

  /**
   * Nombre a mostrar en la chip de cliente seleccionado y en las filas de
   * resultados/frecuentes. Un cliente JURIDICA sólo trae `legal_name`
   * (first_name/last_name quedan vacíos); sin este fallback la fila salía en
   * blanco.
   */
  displayName(customer: PosCustomer): string {
    return customerDisplayName(customer, '');
  }

  establishmentText(establishment: EstablishmentLike | null): string {
    return establishmentSummary(establishment);
  }

  /** Expande a líneas por establecimiento (si aplica) y recorta al tope visible. */
  private visibleRows(
    customers: PosCustomer[],
    query: string,
  ): CustomerEstablishmentRow<PosCustomer>[] {
    if (!this.splitByEstablishment()) {
      return customers.slice(0, 3).map((customer) => ({
        key: String(customer.id),
        customer,
        establishment: null,
      }));
    }
    const rows = buildCustomerEstablishmentRows(customers, query);
    const max = hasEstablishmentRows(rows) ? MAX_ESTABLISHMENT_ROWS : 3;
    return rows.slice(0, max);
  }

  /** Elige la línea: el cliente viaja con su establecimiento (si la línea lo tiene). */
  selectRow(row: CustomerEstablishmentRow<PosCustomer>): void {
    this.selectCustomer(customerFromEstablishmentRow(row));
  }

  selectCustomer(customer: PosCustomer): void {
    // CP-pos-customer-stale (F-002) — an explicit click wins over any draft:
    // drop the form so a typed-but-discarded B can never override the
    // chosen A on the next "Siguiente".
    this.form.reset();
    this.customerSelected.emit(customer);
    this.view.set('overview');
  }

  clearCustomer(): void {
    this.form.reset();
    this.customerCleared.emit();
    this.view.set('overview');
  }

  /**
   * CP-pos-customer-stale — true when the cashier typed any identifier
   * (email, document type/number, or name). Hosts use it to decide whether
   * "Siguiente" must resolve first even when a customer is already attached
   * (F-003: the shell used to skip `resolveIfNeeded()` with a cart customer).
   * Imperative form read at click time — safe outside signals.
   */
  hasFormIdentifiers(): boolean {
    const ids = extractFormIdentifiers(this.readRawForm());
    return ids.hasEmail || ids.hasDocument || ids.hasName;
  }

  /** Single source for the identifier snapshot (guard + resolve share it). */
  private readRawForm(): RawCustomerResolveForm {
    const formSnapshot = this.form.value as {
      email?: string | null;
      documentIdentity?: DocumentIdentityValue | null;
      firstName?: string | null;
    };
    return {
      email: formSnapshot.email,
      documentType:
        formSnapshot.documentIdentity?.documentType as string | null,
      documentNumber: formSnapshot.documentIdentity?.documentNumber,
      firstName: formSnapshot.firstName,
    };
  }

  // ── Resolución unificada (QUI-723) ──────────────────────────────────
  /**
   * Public entry point used by the host's "Siguiente" button. Returns
   * `true` when the customer was resolved (existing or freshly created)
   * and emitted through `customerSelected`; `false` when the cashier has
   * not provided enough data to resolve (no email AND no document).
   *
   * - If a customer was already selected AND the form carries no
   *   identifier (no email, no document, no name), this returns `true`
   *   without re-running the lookup — the untouched wizard keeps its
   *   selection ("short-circuit on empty form", see ADR-01).
   * - If the cashier filled any identifier, it calls `resolveCustomer`
   *   (find-or-create on the backend) and emits the resulting customer
   *   via `customerSelected` — "lo diligenciado manda", so a typed B
   *   always replaces a previously selected A (CP-pos-customer-stale).
   *
   * The Observable completes synchronously in both paths so the host can
   * `await` (or subscribe-and-flag) without juggling timers.
   */
  resolveIfNeeded(): Observable<boolean> {
    // CP-pos-customer-stale — "lo diligenciado manda": short-circuit only
    // on an empty form (see hasFormIdentifiers/readRawForm for the touched
    // definition: a picked document type alone already counts as touched).
    if (
      shouldShortCircuitResolve(
        !!this.selectedCustomer(),
        extractFormIdentifiers(this.readRawForm()),
      )
    ) {
      return of(true);
    }
    if (!this.canResolve()) {
      this.markFormTouched();
      this.toastService.info(
        'Ingresa un email, un documento o un nombre para continuar',
      );
      return of(false);
    }
    const deliveryAddress = this.pendingDeliveryAddress();
    if (deliveryAddress === 'invalid') {
      this.showDeliveryErrors.set(true);
      this.toastService.info(
        'Completa la dirección de entrega o déjala en blanco para escribirla después',
      );
      return of(false);
    }

    const value = this.form.value;
    const documentIdentity = value.documentIdentity as DocumentIdentityValue | null;
    const hasEmail = !!value.email?.trim();
    const hasDocument = !!(
      documentIdentity?.documentType && documentIdentity?.documentNumber?.trim()
    );
    const request: CreatePosCustomerRequest = {
      email: value.email?.trim() || undefined,
      first_name: value.firstName?.trim() || undefined,
      last_name: value.lastName?.trim() || undefined,
      phone: value.phone?.trim() || undefined,
      document_type: documentIdentity?.documentType || undefined,
      document_number: documentIdentity?.documentNumber?.trim() || undefined,
      // QUI-734 (B.4) — quick-sale por nombre: solo cuando NO hay email ni
      // documento (la prioridad de match es email → documento → nombre).
      name_only: !hasEmail && !hasDocument ? true : undefined,
    };
    // QUI-1217 — solo los permisos que el cajero tocó (ausente = sin cambio).
    const contactCtrl = this.form.controls['contact_consent'];
    const smartAdsCtrl = this.form.controls['smart_ads_consent'];
    if (contactCtrl.dirty) request.contact_consent = !!contactCtrl.value;
    if (smartAdsCtrl.dirty) request.smart_ads_consent = !!smartAdsCtrl.value;
    if (contactCtrl.dirty || smartAdsCtrl.dirty) request.consent_source = 'pos';

    this.resolving.set(true);

    return this.customerService.resolveCustomer(request).pipe(
      switchMap((result) => {
        if (!deliveryAddress || (result.document_conflict && this.requiresElectronicInvoicing())) {
          return of(result);
        }
        return this.saveDeliveryAddress(result.customer, deliveryAddress).pipe(
          map((customer) => ({ ...result, customer })),
        );
      }),
      map(
        (result): boolean => {
          const { customer, was_created, was_updated, document_conflict } =
            result;

          if (document_conflict && this.requiresElectronicInvoicing()) {
            this.documentConflict.set(true);
            this.resolving.set(false);
            this.toastService.error(
              'El documento ingresado no coincide con la ficha del cliente; edita la ficha antes de facturar',
            );
            return false;
          }
          this.documentConflict.set(false);

          this.customerSelected.emit(customer);
          this.view.set('overview');
          this.form.reset();
          this.resetDeliveryAddress();
          this.resolving.set(false);
          if (was_created) {
            this.toastService.success('Cliente creado correctamente');
          } else if (was_updated) {
            this.toastService.success('Cliente actualizado con los nuevos datos');
          } else {
            // Match found but nothing to update — close the feedback loop so
            // the cashier sees confirmation that the existing customer was
            // reused (otherwise the wizard advances silently).
            const name =
              customerDisplayName(customer, '') ||
              customer.email ||
              'seleccionado';
            this.toastService.success(`Cliente encontrado: ${name}`);
          }
          return true;
        },
      ),
      catchError((error: unknown) => {
        this.resolving.set(false);
        this.toastService.error(this.resolveErrorMessage(error));
        return of(false);
      }),
    );
  }

  onDeliveryAddressChange(address: AddressPayload): void {
    this.deliveryDraft.set(address);
  }

  /**
   * Dirección de entrega que acompaña al cliente nuevo: null sin escribir
   * (es opcional), 'invalid' si quedó a medias.
   */
  private pendingDeliveryAddress(): AddressPayload | null | 'invalid' {
    if (!this.deliveryAddress() || this.minimalInvoiceMode() || !this.deliveryTyped()) return null;
    if (!this.deliveryDraftValid()) return 'invalid';
    const draft = this.deliveryDraft()!;
    const reference = this.deliveryRefForm.controls.reference.value.trim();
    return {
      ...draft,
      address_line1: draft.address_line1!.trim(),
      address_line2: reference || draft.address_line2 || null,
    };
  }

  /**
   * Guarda la dirección en la libreta del cliente y lo devuelve con ella
   * elegida. Si no se puede guardar, el cliente sigue (ya existe) y el
   * cajero la escribe en el domicilio.
   */
  private saveDeliveryAddress(customer: PosCustomer, address: AddressPayload): Observable<PosCustomer> {
    const phone = address.phone_number || this.form.value.phone?.trim() || customer.phone || null;
    const dto: CustomerAddressPayload = {
      address_line_1: address.address_line1 ?? '',
      city: address.city ?? '',
      state: address.state_province ?? '',
      country: address.country_code || 'CO',
      type: 'shipping',
      customer_id: customer.id,
      is_primary: !customer.addresses?.length,
    };
    if (address.address_line2) dto.address_line_2 = address.address_line2;
    if (address.postal_code) dto.postal_code = address.postal_code;
    if (address.latitude != null) dto.latitude = String(address.latitude);
    if (address.longitude != null) dto.longitude = String(address.longitude);
    if (address.municipality_code) dto.municipality_code = address.municipality_code;
    if (phone) dto.phone_number = phone;
    return this.injector.get(CustomersService).createCustomerAddress(dto).pipe(
      map((created) => {
        const id = Number(created?.id);
        if (!Number.isInteger(id) || id <= 0) return customer;
        const saved: PosCustomerAddress = {
          id,
          address_line1: dto.address_line_1,
          address_line2: dto.address_line_2,
          city: dto.city,
          state_province: dto.state,
          postal_code: dto.postal_code,
          country_code: dto.country,
          phone_number: phone ?? undefined,
          latitude: address.latitude,
          longitude: address.longitude,
          type: 'shipping',
          is_primary: !!dto.is_primary,
          municipality_code: dto.municipality_code ?? null,
        };
        return {
          ...customer,
          addresses: [...(customer.addresses ?? []).filter((a) => a.id !== id), saved],
          preferred_address_id: id,
        };
      }),
      catchError(() => {
        this.toastService.warning(
          'El cliente quedó creado, pero no se pudo guardar la dirección: escríbela en el domicilio',
        );
        return of(customer);
      }),
    );
  }

  private resetDeliveryAddress(): void {
    this.deliveryDraft.set(null);
    this.deliveryDraftValid.set(false);
    this.showDeliveryErrors.set(false);
    this.deliveryRefForm.reset();
    this.deliveryFormKey.update((k) => k + 1);
  }

  /**
   * Backward-compatible alias used by any hosts that still pass through the
   * form's `(ngSubmit)` event. New hosts should call `resolveIfNeeded()`
   * from their "Siguiente" handler.
   */
  onResolve(): void {
    this.resolveIfNeeded().subscribe();
  }

  private markFormTouched(): void {
    Object.keys(this.form.controls).forEach((key) =>
      this.form.get(key)?.markAsTouched(),
    );
  }

  private resolveErrorMessage(error: unknown): string {
    const err = error as
      | { error?: { message?: string }; message?: string }
      | undefined;
    return err?.error?.message || err?.message || 'Error al resolver cliente';
  }

  /** Limpia el form, resultados y vuelve a 'overview'. Los anfitriones lo llaman al cerrar el modal. */
  reset(): void {
    this.form.reset();
    this.resetDeliveryAddress();
    this.results.set([]);
    this.isSearching.set(false);
    this.searchPerformed.set(false);
    this.resolving.set(false);
    this.query.set('');
    this.lastQuery.set('');
    // CP-pos-customer-stale (F-008) — en modo factura mínima no existe tab de
    // búsqueda: volver a la vista mínima en vez del buscador general.
    if (this.minimalInvoiceMode()) {
      this.activeTab.set('create');
      this.view.set('search');
    } else {
      this.activeTab.set('search');
      this.view.set('overview');
    }
  }
}
