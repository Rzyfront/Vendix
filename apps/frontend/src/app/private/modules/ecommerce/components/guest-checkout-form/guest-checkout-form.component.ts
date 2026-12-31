import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { distinctUntilChanged, startWith, skip } from 'rxjs';
import {
  AbstractControl,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';

import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import {
  InputButtonOption,
  InputButtonsComponent,
} from '../../../../../shared/components/input-buttons/input-buttons.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../shared/components/selector/selector.component';
import { GuestCheckoutData } from '../guest-checkout-data-modal/guest-checkout-data-modal.component';
import { phoneDigitsValidator } from '../../utils/address-validators';
import {
  DOCUMENT_TYPES,
  DocumentTypeCode,
  findDocumentType,
} from '../../../../../shared/constants/document-types';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Tipos que se ofrecen al comprador (los de `identification_type_enum`, que
 * es lo que acepta el servidor; pasaporte es `PA`).
 */
const GUEST_DOCUMENT_TYPES: readonly DocumentTypeCode[] = ['CC', 'NIT', 'CE', 'PA', 'TI'];

/** Número sin espacios ni puntos, en mayúsculas (el guion del DV de un NIT se queda). */
const cleanDocumentNumber = (value: string): string =>
  value.trim().toUpperCase().replace(/[\s.]/g, '');

const GUEST_FIELDS = [
  'first_name',
  'last_name',
  'phone',
  'email',
  'document_type',
  'document_number',
  'legal_name',
] as const;
type GuestField = (typeof GUEST_FIELDS)[number];

/** Nombre de cada campo tal como lo lee el comprador. */
const GUEST_FIELD_LABELS: Record<GuestField, string> = {
  first_name: 'Nombre',
  last_name: 'Apellido',
  phone: 'Número de celular',
  email: 'Correo',
  document_type: 'Tipo de documento',
  document_number: 'Número de documento',
  legal_name: 'Razón social',
};

/**
 * QUI-1227 (decisión 12): datos del comprador sin cuenta DENTRO del checkout,
 * sin ventana obligatoria, para pedidos y reservas.
 *
 * Obligatorios: nombre y número (un solo campo de nombre, QUI-1543; el
 * apellido se pide solo para la factura a una persona). Correo obligatorio solo al reservar (el
 * servidor lo exige, STATION_BOOKING_014). Debajo, el enlace «Agregar datos
 * de facturación» despliega el tipo de persona (natural por defecto): natural
 * pide tipo y número de documento y se factura con nombre y apellido; jurídica
 * pide razón social y NIT. Con cualquiera, el correo (14A). Sin documento la venta sale a Consumidor Final, como hoy;
 * con documento se pide el correo, porque la factura a nombre del comprador
 * necesita un cliente con correo (allí llega la factura electrónica).
 *
 * El checkout lee `validate()` antes de avanzar o confirmar y `value()` para
 * armar `guest_customer`.
 */
@Component({
  selector: 'app-guest-checkout-form',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    IconComponent,
    InputComponent,
    InputButtonsComponent,
    SelectorComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="guest-form" aria-labelledby="guest-form-title">
      <header class="guest-form__header">
        <span class="guest-form__icon" aria-hidden="true">
          <app-icon name="user" [size]="18" />
        </span>
        <div>
          <h2 id="guest-form-title" class="guest-form__title">Tus datos</h2>
          <p class="guest-form__hint">
            {{
              requireEmail()
                ? 'Para confirmar tu reserva sin cuenta necesitamos tu nombre, número y correo.'
                : 'Solo tu nombre y tu número para coordinar el pedido. No necesitas cuenta.'
            }}
          </p>
        </div>
      </header>

      <form [formGroup]="form" class="guest-form__grid" (submit)="$event.preventDefault()">
        <app-input
          label="Nombre"
          formControlName="first_name"
          placeholder="Tu nombre"
          [required]="true"
          [error]="errorFor('first_name')"
        />
        <app-input
          label="Número de celular"
          type="tel"
          formControlName="phone"
          placeholder="300 000 0000"
          [required]="true"
          [error]="errorFor('phone')"
        />
        @if (requireEmail()) {
          <app-input
            label="Correo"
            type="email"
            formControlName="email"
            placeholder="correo@ejemplo.com"
            [required]="true"
            [error]="errorFor('email')"
          />
        }
      </form>

      @if (invoicingEnabled()) {
        <button
          type="button"
          class="guest-form__billing-link"
          [attr.aria-expanded]="billingOpen()"
          aria-controls="guest-billing-fields"
          (click)="toggleBilling()"
        >
          <app-icon [name]="billingOpen() ? 'minus' : 'plus'" [size]="16" />
          {{ billingOpen() ? 'Quitar datos de facturación' : 'Agregar datos de facturación' }}
        </button>

        @if (billingOpen()) {
          <div id="guest-billing-fields" class="guest-form__billing" [formGroup]="form">
            <app-input-buttons
              label="Tipo de persona"
              formControlName="person_type"
              [options]="personTypeOptions"
              customContainerClass="!h-[54px]"
            />
            <p class="guest-form__hint">
              {{
                isCompany()
                  ? 'La factura sale a nombre de la empresa. Tu nombre queda solo como contacto del pedido.'
                  : 'La factura electrónica sale con tu nombre y apellido. Si no escribes tu documento, la venta sale a Consumidor Final.'
              }}
            </p>
            <div class="guest-form__grid">
              @if (isCompany()) {
                <app-input
                  label="Razón social"
                  formControlName="legal_name"
                  placeholder="Nombre de la empresa"
                  [required]="true"
                  [error]="errorFor('legal_name')"
                />
              } @else {
                <app-selector
                  label="Tipo de documento"
                  formControlName="document_type"
                  placeholder="Seleccionar"
                  [options]="documentTypeOptions"
                  [errorText]="errorFor('document_type') ?? ''"
                />
                <!-- QUI-1543: solo la factura a una persona necesita el apellido. -->
                <app-input
                  label="Apellido"
                  formControlName="last_name"
                  placeholder="Tu apellido"
                  [required]="needsLastName()"
                  [error]="errorFor('last_name')"
                />
              }
              <app-input
                [label]="isCompany() ? 'NIT de la empresa' : 'Número de documento'"
                formControlName="document_number"
                [placeholder]="documentPlaceholder()"
                [required]="isCompany()"
                [error]="errorFor('document_number')"
              />
              @if (!requireEmail()) {
                <app-input
                  label="Correo para la factura"
                  type="email"
                  formControlName="email"
                  placeholder="correo@ejemplo.com"
                  [required]="isCompany() || hasDocument()"
                  [error]="errorFor('email')"
                />
              }
            </div>
          </div>
        }
      }
    </section>
  `,
  styles: [
    `
      :host {
        display: block;
      }

      .guest-form {
        display: flex;
        flex-direction: column;
        gap: 1rem;
        padding: 1rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-lg);
        background: var(--color-surface);
      }

      .guest-form__header {
        display: flex;
        align-items: flex-start;
        gap: 0.75rem;
      }

      .guest-form__icon {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 36px;
        height: 36px;
        border-radius: var(--radius-md);
        background: var(--color-muted);
        color: var(--vx-primary-text, var(--color-primary));
      }

      .guest-form__title {
        margin: 0;
        font-size: var(--fs-base);
        font-weight: var(--fw-semibold);
        color: var(--color-text-primary);
      }

      .guest-form__hint {
        margin: 0.125rem 0 0;
        font-size: var(--fs-xs);
        color: var(--color-text-secondary);
      }

      .guest-form__grid {
        display: grid;
        grid-template-columns: 1fr;
        gap: 0.75rem;
      }

      .guest-form__billing-link {
        align-self: flex-start;
        display: inline-flex;
        align-items: center;
        gap: 0.375rem;
        min-height: 44px;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--vx-primary-text, var(--color-primary));
        font: inherit;
        font-size: var(--fs-sm);
        font-weight: var(--fw-semibold);
        cursor: pointer;
      }

      .guest-form__billing-link:hover {
        text-decoration: underline;
      }

      .guest-form__billing-link:focus-visible {
        outline: 2px solid var(--color-ring, var(--color-primary));
        outline-offset: 2px;
        border-radius: var(--radius-sm);
      }

      .guest-form__billing {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
        padding-top: 0.75rem;
        border-top: 1px dashed var(--color-border);
      }

      @media (min-width: 640px) {
        .guest-form__grid {
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }
      }
    `,
  ],
})
export class GuestCheckoutFormComponent {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  /** Reserva sin cuenta: el correo pasa a ser obligatorio. */
  readonly requireEmail = input<boolean>(false);
  /** La tienda emite factura electrónica: habilita «Agregar datos de facturación». */
  readonly invoicingEnabled = input<boolean>(false);

  /** Número escrito (sin validar): es también el teléfono de la entrega. */
  readonly phoneChange = output<string>();
  /** El comprador cambió algún dato: el aviso anterior ya no aplica. */
  readonly edited = output<void>();

  readonly personTypeOptions: InputButtonOption[] = [
    { value: 'NATURAL', label: 'Persona natural' },
    { value: 'JURIDICA', label: 'Persona jurídica' },
  ];

  readonly documentTypeOptions: SelectorOption[] = DOCUMENT_TYPES.filter((t) =>
    GUEST_DOCUMENT_TYPES.includes(t.code),
  ).map((t) => ({
    value: t.code,
    label: t.code === 'NIT' ? t.label : `${t.label} (${t.code})`,
  }));

  readonly form = new FormGroup({
    first_name: new FormControl('', { nonNullable: true }),
    last_name: new FormControl('', { nonNullable: true }),
    phone: new FormControl('', {
      nonNullable: true,
      validators: [Validators.pattern(/^[\d+#*\s()-]*$/), phoneDigitsValidator()],
    }),
    email: new FormControl('', { nonNullable: true }),
    person_type: new FormControl<'NATURAL' | 'JURIDICA'>('NATURAL', { nonNullable: true }),
    document_type: new FormControl('', { nonNullable: true }),
    document_number: new FormControl('', { nonNullable: true }),
    legal_name: new FormControl('', { nonNullable: true }),
  });

  readonly billingOpen = signal(false);
  /** Se pintan errores solo tras intentar avanzar (no mientras escribe). */
  private readonly submitted = signal(false);
  /** Re-evalúa los errores con cada cambio del formulario (OnPush + signals). */
  private readonly formValue = toSignal(this.form.valueChanges, {
    initialValue: this.form.getRawValue(),
  });

  readonly hasDocument = computed(
    () => this.billingOpen() && !!this.formValue().document_number?.trim(),
  );

  /** Factura a una empresa: la razón social es el nombre del titular. */
  readonly isCompany = computed(
    () => this.billingOpen() && this.formValue().person_type === 'JURIDICA',
  );

  /** Ejemplo del número según el tipo elegido. */
  readonly documentPlaceholder = computed(
    () => findDocumentType(this.formValue().document_type)?.placeholder ?? 'Número',
  );

  /**
   * Factura a una persona (también con NIT): la DIAN pide nombre y apellido;
   * sin apellido la venta saldría a Consumidor Final.
   */
  readonly needsLastName = computed(
    () => this.hasDocument() && !!this.formValue().document_type && !this.isCompany(),
  );

  constructor() {
    this.form.controls.phone.valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe((phone) => this.phoneChange.emit(phone));
    this.form.valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.edited.emit());

    // Cambiar de persona limpia los datos de la otra: nunca se envía un NIT o
    // una razón social que ya no están a la vista. La empresa siempre va con NIT.
    const personType = this.form.controls.person_type;
    personType.valueChanges
      .pipe(startWith(personType.value), distinctUntilChanged(), skip(1), takeUntilDestroyed())
      .subscribe((type) =>
        this.form.patchValue({
          document_type: type === 'JURIDICA' ? 'NIT' : '',
          document_number: '',
          legal_name: '',
        }),
      );
  }

  toggleBilling(): void {
    if (this.billingOpen()) {
      this.form.patchValue({
        person_type: 'NATURAL',
        document_type: '',
        document_number: '',
        legal_name: '',
        last_name: '',
        ...(this.requireEmail() ? {} : { email: '' }),
      });
    }
    this.billingOpen.update((open) => !open);
  }

  /** Mensaje del campo (o `undefined`). Solo tras el primer intento. */
  errorFor(field: GuestField): string | undefined {
    this.formValue();
    if (!this.submitted()) return undefined;
    return this.fieldError(field);
  }

  /** Marca el intento y dice si se puede seguir. */
  validate(): boolean {
    this.submitted.set(true);
    this.form.markAllAsTouched();
    return GUEST_FIELDS.every((f) => !this.fieldError(f));
  }

  /**
   * Qué falta o está mal, con nombre propio: si es un solo dato, su mensaje;
   * si son varios, la lista. Vacío si todo está bien.
   */
  pendingMessage(): string {
    const pending = GUEST_FIELDS.filter((f) => this.fieldError(f));
    if (pending.length === 1) return `${this.fieldError(pending[0])}.`;
    const names = pending.map((f) =>
      f === 'document_number' && this.isCompany() ? 'NIT' : GUEST_FIELD_LABELS[f],
    );
    return names.length
      ? `Revisa estos datos: ${names.slice(0, -1).join(', ')} y ${names.at(-1)}.`
      : '';
  }

  /** Primer campo que falta o está mal, en el orden en que se ven. */
  firstPendingField(): HTMLElement | null {
    const fields = this.host.nativeElement.querySelectorAll<HTMLElement>('[formcontrolname]');
    return (
      Array.from(fields).find((el) =>
        GUEST_FIELDS.some((f) => f === el.getAttribute('formcontrolname') && this.fieldError(f)),
      ) ?? null
    );
  }

  /** Lleva al primer campo con error y lo deja listo para escribir. */
  focusFirstError(): void {
    const target = this.firstPendingField();
    if (!target) return;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.querySelector<HTMLElement>('input, select, button')?.focus({ preventScroll: true });
  }

  /** Datos para `guest_customer`: solo lo escrito, recortado. */
  value(): GuestCheckoutData {
    const raw = this.form.getRawValue();
    const billing = this.billingOpen();
    const pick = (v: string) => v.trim() || undefined;
    const data: GuestCheckoutData = {
      first_name: pick(raw.first_name),
      last_name: billing && !this.isCompany() ? pick(raw.last_name) : undefined,
      phone: pick(raw.phone),
      email: this.requireEmail() || billing ? pick(raw.email) : undefined,
      document_type: billing && pick(raw.document_number) ? pick(raw.document_type) : undefined,
      document_number: billing ? pick(cleanDocumentNumber(raw.document_number)) : undefined,
      legal_name: this.isCompany() ? pick(raw.legal_name) : undefined,
      person_type: this.hasDocument() ? raw.person_type : undefined,
    };
    return Object.fromEntries(
      Object.entries(data).filter(([, v]) => v !== undefined),
    ) as GuestCheckoutData;
  }

  private fieldError(field: GuestField): string | undefined {
    const c = this.form.controls;
    const value = (ctrl: AbstractControl) => String(ctrl.value ?? '').trim();
    switch (field) {
      case 'first_name':
        return value(c.first_name) ? undefined : 'Escribe tu nombre';
      case 'phone':
        if (!value(c.phone)) return 'Escribe tu número de celular';
        return c.phone.invalid ? 'Escribe un número de celular válido' : undefined;
      case 'email': {
        const email = value(c.email);
        const shown = this.requireEmail() || this.billingOpen();
        if (!shown) return undefined;
        if (!email) {
          if (this.requireEmail()) return 'El correo es obligatorio para reservar';
          return this.isCompany() || this.hasDocument()
            ? 'Escribe el correo donde te llega la factura'
            : undefined;
        }
        return EMAIL_PATTERN.test(email) ? undefined : 'Escribe un correo válido';
      }
      case 'document_type':
        return this.hasDocument() && !value(c.document_type)
          ? 'Elige el tipo de documento'
          : undefined;
      case 'document_number': {
        if (this.isCompany() && !this.hasDocument()) return 'Escribe el NIT de la empresa';
        const type = findDocumentType(value(c.document_type));
        if (!this.hasDocument() || !type) return undefined;
        return type.regex.test(cleanDocumentNumber(c.document_number.value))
          ? undefined
          : `Escribe un número válido de ${type.label}`;
      }
      case 'legal_name':
        return this.isCompany() && !value(c.legal_name)
          ? 'Escribe la razón social de la empresa'
          : undefined;
      case 'last_name':
        return this.needsLastName() && !value(c.last_name)
          ? 'Escribe tu apellido para la factura'
          : undefined;
    }
  }
}
