import {
  Component,
  forwardRef,
  inject,
  ElementRef,
  input,
  output,
  signal,
  computed,
  viewChild,
} from '@angular/core';

import {
  ControlValueAccessor,
  NG_VALUE_ACCESSOR,
  AbstractControl,
} from '@angular/forms';

import { FormStyleVariant } from '../../types/form.types';
// Mensajes de los validadores DIAN. Un solo mapa para que las cuatro superficies
// de configuración DIAN expliquen el mismo rechazo con el mismo texto.
import { DIAN_VALIDATION_MESSAGES } from '../../utils/dian-validators';
import { CurrencyFormatService } from '../../pipes/currency/currency.pipe';
import { IconComponent } from '../icon/icon.component';
import { TooltipComponent } from '../tooltip/tooltip.component';

export type InputType =
  | 'text'
  | 'email'
  | 'password'
  | 'number'
  | 'tel'
  | 'url'
  | 'search'
  | 'date'
  | 'time'
  | 'datetime-local'
  | 'color';
export type InputSize = 'sm' | 'md' | 'lg';

@Component({
  selector: 'app-input',
  standalone: true,
  imports: [IconComponent, TooltipComponent],
  providers: [
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: forwardRef(() => InputComponent),
      multi: true,
    },
  ],
  template: `
    <div [class]="'w-full ' + customWrapperClass()">
      <!-- Label -->
      @if (label()) {
        <div [class]="labelClasses + ' label-with-tooltip'">
          <label [for]="inputId()" [class]="labelClasses">
            <span>{{ label() }}</span>
            @if (required()) {
              <span class="text-[var(--color-destructive)] ml-1" aria-hidden="true">*</span>
            }
          </label>
          @if (tooltipText()) {
            <app-tooltip
              [content]="tooltipText()"
              [position]="tooltipPosition()"
              [visible]="tooltipVisible()"
            >
              <button
                type="button"
                class="help-icon"
                [attr.aria-label]="'Ayuda para ' + label()"
              >
                <app-icon name="help-circle" [size]="14"></app-icon>
              </button>
            </app-tooltip>
          }
        </div>
      }

      <!-- Input wrapper -->
      <div class="relative">
        <!-- Prefix icon -->
        @if (prefixIcon()) {
          <div
            class="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none"
          >
            <ng-content select="[slot=prefix-icon]"></ng-content>
          </div>
        }

        <!-- Input field -->
        <input
          #inputRef
          [id]="inputId()"
          [type]="actualInputType"
          [attr.inputmode]="currency() ? 'decimal' : inputMode()"
          [placeholder]="placeholder()"
          [disabled]="isDisabled()"
          [readonly]="readonly()"
          [value]="value()"
          [step]="step()"
          [min]="min()"
          [max]="max()"
          [attr.maxlength]="resolvedMaxLength()"
          [attr.aria-label]="label() ? null : ariaLabel() || null"
          [attr.aria-required]="required() ? 'true' : null"
          [attr.aria-invalid]="hasError()"
          [attr.aria-describedby]="hasError() ? errorId() : null"
          [class]="inputClasses"
          [style]="customInputStyle()"
          (input)="onInput($event)"
          (blur)="onBlur()"
          (focus)="onFocus()"
          (keydown)="onKeydown($event)"
          (paste)="onPaste($event)"
        />

        <!-- Password visibility toggle -->
        @if (type() === 'password') {
          <button
            type="button"
            class="password-visibility-toggle absolute inset-y-0 right-0 pr-3 flex items-center text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-50"
            [disabled]="isDisabled()"
            (click)="togglePasswordVisibility()"
            [attr.aria-label]="
              showPassword() ? 'Ocultar contraseña' : 'Mostrar contraseña'
            "
            [attr.aria-pressed]="showPassword()"
          >
            <!-- Eye icon (show password) -->
            @if (!showPassword()) {
              <svg
                class="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                />
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                />
              </svg>
            }
            <!-- Eye-off icon (hide password) -->
            @if (showPassword()) {
              <svg
                class="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
                />
              </svg>
            }
          </button>
        }

        <!-- Suffix icon (only show if not password type) -->
        @if (suffixIcon() && type() !== 'password') {
          <div
            class="absolute inset-y-0 right-0 pr-3 flex items-center"
            [class.pointer-events-none]="!suffixClickable()"
            (click)="onSuffixClick()"
          >
            <ng-content select="[slot=suffix-icon]"></ng-content>
          </div>
        }
      </div>

      <!-- Helper text -->
      @if (helperText() && !getValidationError()) {
        <p class="mt-2 text-sm text-[var(--color-text-secondary)]">
          {{ helperText() }}
        </p>
      }

      <!-- Error message -->
      @if (getValidationError()) {
        <p
          class="mt-2 text-sm text-[var(--color-destructive)]"
          [id]="errorId()"
        >
          {{ getValidationError() }}
        </p>
      }
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
      }

      /* Hide number input spinners */
      input[type='number']::-webkit-outer-spin-button,
      input[type='number']::-webkit-inner-spin-button {
        -webkit-appearance: none;
        margin: 0;
      }
      input[type='number'] {
        -moz-appearance: textfield;
        appearance: textfield;
      }

      /* Tooltip help icon styles */
      .label-with-tooltip {
        display: flex;
        align-items: center;
        gap: 0.25rem;
      }

      .label-with-tooltip label {
        margin-bottom: 0;
      }

      @media (prefers-reduced-motion: reduce) {
        .password-visibility-toggle,
        .help-icon {
          transition: none;
        }
      }

      .help-icon {
        padding: 0;
        border: 0;
        background: none;
        font: inherit;
        line-height: 0;
        color: var(--color-text-muted);
        cursor: help;
        position: relative;
        display: inline-flex;
        transition: color 0.2s ease;
      }

      .help-icon:hover {
        color: var(--vx-primary-text, var(--color-primary));
      }
    `,
  ],
})
export class InputComponent implements ControlValueAccessor {
  readonly label = input<string>('');
  /** Accessible name when there is no visible `label`. */
  readonly ariaLabel = input<string>('');
  readonly placeholder = input('');
  readonly type = input<InputType>('text');
  readonly size = input<InputSize>('md');
  readonly styleVariant = input<FormStyleVariant>('modern');
  readonly disabled = input<boolean>(false);
  private disabledState = signal(false);
  readonly readonly = input(false);
  readonly required = input(false);
  readonly error = input<string>();
  readonly helperText = input<string>('');
  readonly prefixIcon = input(false);
  readonly suffixIcon = input(false);
  readonly suffixClickable = input(false);
  readonly control = input<AbstractControl | null>();
  readonly step = input<string | number>();
  readonly min = input<string | number>();
  readonly max = input<string | number>();
  readonly maxlength = input<number | null>(null);

  // Nuevos inputs para personalización de estilos
  readonly customInputStyle = input('');
  readonly customWrapperClass = input('');
  readonly customLabelClass = input('');
  readonly customInputClass = input('');
  readonly customClasses = input('');
  readonly tooltipText = input<string>('');
  readonly tooltipPosition = input<'top' | 'bottom' | 'left' | 'right'>('top');
  readonly tooltipVisible = input<boolean | undefined>(undefined);
  readonly currency = input(false);
  /**
   * Teclado del móvil sin cambiar el tipo (`numeric` en un `type="text"`): el
   * control recibe el texto crudo («1,5») en vez del vacío que da un
   * `type="number"` inválido en algunos navegadores, y su validador lo rechaza.
   */
  readonly inputMode = input<'numeric' | 'decimal' | 'text' | null>(null);
  readonly currencyDecimals = input<number>();
  readonly allowNegative = input(false);

  /**
   * Valor tecleado.
   *
   * En modo NORMAL es el texto del control tal cual.
   *
   * En modo `currency` es el número CANÓNICO ya parseado, serializado como
   * cadena (`"1500000"`, `"1500000.5"`, `""` cuando el campo queda vacío) —
   * NUNCA el texto formateado con separadores de miles. Emitir `"1.500.000"`
   * (o `"1,500,000"`, según `format_style`) convertía a este control de dinero
   * en una trampa: todo consumidor que hiciera `Number($event)` recibía `NaN`
   * y, si su código trataba el `NaN` como "campo vacío", el valor tecleado se
   * borraba en silencio. Ocurría de verdad en el paso de recepción del POP:
   * teclear cualquier precio base ≥ 1000 anulaba el override sin decir nada.
   *
   * El texto formateado sigue siendo lo que se PINTA (`value()`), que es su
   * lugar: es una salida de presentación, no un valor. El tipo `string` no
   * cambia, así que los consumidores que no usan `[currency]` —la inmensa
   * mayoría— no se enteran de esta nota.
   */
  readonly inputChange = output<string>();
  readonly inputFocus = output<void>();
  readonly inputBlur = output<void>();
  readonly suffixClick = output<void>();

  value = signal('');
  inputId = signal(`input-${Math.random().toString(36).substr(2, 9)}`);
  showPassword = signal(false);

  /**
   * Id determinista del mensaje de error, derivado del id del input. Se usa
   * para `aria-describedby` (y como `id` del `<p>` de error) de modo que el
   * lector de pantalla anuncie el motivo del rechazo junto al campo.
   */
  readonly errorId = computed(() => `${this.inputId()}-error`);

  readonly inputRef =
    viewChild.required<ElementRef<HTMLInputElement>>('inputRef');

  private currencyService = inject(CurrencyFormatService);
  private currencyRawValue: number | null = null;
  private isCurrencyFocused = false;

  // ControlValueAccessor implementation
  private onChange = (value: any) => {};
  private onTouched = () => {};

  writeValue(value: any): void {
    if (this.currency()) {
      this.currencyRawValue = value != null ? Number(value) : null;
      if (!this.isCurrencyFocused) {
        this.value.set(this.currencyFormatForDisplay(this.currencyRawValue));
      }
    } else {
      this.value.set(value || '');
    }
  }

  registerOnChange(fn: (value: any) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.disabledState.set(isDisabled);
  }

  isDisabled(): boolean {
    return this.disabled() || this.disabledState();
  }

  get labelClasses(): string {
    const baseClasses = ['block', 'font-medium', 'mb-2'];

    if (this.styleVariant() === 'modern') {
      // Modern: iOS-inspired uppercase labels
      return [
        ...baseClasses,
        'text-[11px]',
        'uppercase',
        'tracking-[0.05em]',
        'text-[var(--color-text-muted)]',
        this.customLabelClass(),
      ]
        .filter(Boolean)
        .join(' ');
    }

    // Classic: standard labels
    return [
      ...baseClasses,
      'text-sm',
      'text-[var(--color-text-primary)]',
      this.customLabelClass(),
    ]
      .filter(Boolean)
      .join(' ');
  }

  get inputClasses(): string {
    // Clases base comunes
    const baseClasses = [
      'vx-field',
      'block',
      'w-full',
      'border',
      'transition-colors',
      'duration-200',
      'focus:outline-none',
      'placeholder:text-text-muted',
    ];

    // Clases de validación por estado
    let stateClasses: string[];
    const control = this.control();
    if (control?.invalid && control?.touched) {
      stateClasses = [
        'border-[var(--color-destructive)]',
        'focus:border-[var(--color-destructive)]',
        'bg-[rgba(239,68,68,0.1)]',
      ];
    } else if (control?.valid && control?.touched && control?.value) {
      stateClasses = [
        'border-[var(--color-primary)]',
        'focus:border-[var(--color-primary)]',
        'bg-[rgba(126,215,165,0.1)]',
      ];
    } else {
      stateClasses = [
        'border-border',
        'hover:border-[var(--color-primary)]',
        'focus:border-[var(--color-primary)]',
      ];
    }

    // Padding horizontal condicional — evita conflicto px-* vs pl-*/pr-* en Tailwind v4
    const basePadding: Record<string, { pl: string[]; pr: string[] }> = {
      sm: { pl: ['pl-3'], pr: ['pr-3'] },
      md: { pl: ['pl-3', 'sm:pl-4'], pr: ['pr-3', 'sm:pr-4'] },
      lg: { pl: ['pl-4'], pr: ['pr-4'] },
    };
    const leftPadding = this.prefixIcon()
      ? ['pl-10']
      : basePadding[this.size()].pl;
    const rightPadding =
      this.suffixIcon() || this.type() === 'password'
        ? ['pr-10']
        : basePadding[this.size()].pr;

    let variantClasses: string[];

    // Unified height system (matches ButtonComponent)
    // sm: 32px mobile → 36px desktop
    // md: 40px mobile → 44px desktop
    // lg: 48px mobile → 52px desktop
    const sizeClasses = {
      sm: ['h-8', 'sm:h-9', 'text-sm'],
      md: ['h-10', 'sm:h-11', 'text-sm', 'sm:text-base'],
      lg: ['h-12', 'sm:h-[52px]', 'text-base', 'sm:text-lg'],
    };

    if (this.styleVariant() === 'modern') {
      // Modern: iOS-inspired with shadow focus
      variantClasses = [
        ...sizeClasses[this.size()],
        'rounded-xl',
        'bg-[var(--color-background)]',
        'focus:bg-[var(--color-surface)]',
        'focus:shadow-[0_0_0_2px_var(--color-ring)]',
        control?.invalid && control?.touched
          ? 'focus:shadow-[0_0_0_2px_rgba(239,68,68,0.3)]'
          : '',
      ];
    } else {
      // Classic: with ring focus
      variantClasses = [
        ...sizeClasses[this.size()],
        'rounded-xl',
        'focus:ring-2',
        control?.invalid && control?.touched
          ? 'focus:ring-[var(--color-destructive)]/30'
          : 'focus:ring-[var(--color-ring)]',
      ];
    }

    // Combinar todas las clases
    const classes = [
      ...baseClasses,
      ...variantClasses,
      ...stateClasses,
      ...leftPadding,
      ...rightPadding,
    ];

    // Agregar clases personalizadas
    const customInputClass = this.customInputClass();
    if (customInputClass) {
      classes.push(customInputClass);
    }
    const customClasses = this.customClasses();
    if (customClasses) {
      classes.push(customClasses);
    }

    return classes.filter(Boolean).join(' ');
  }

  /**
   * ¿El campo está en error? Alimenta `aria-invalid` y `aria-describedby`.
   * Es el mismo veredicto que pinta el `<p>` de error, para que la semántica
   * ARIA nunca diverja del mensaje visible.
   */
  hasError(): boolean {
    return !!this.getValidationError();
  }

  getValidationError(): string | null {
    const error = this.error();
    if (error) {
      return error;
    }

    const control = this.control();
    if (!control || !control.errors || !control.touched) {
      return null;
    }

    const errors = control.errors;
    if (errors['required']) {
      return 'Este campo es requerido.';
    }
    if (errors['email']) {
      return 'Debe ser un email válido.';
    }
    if (errors['maxlength']) {
      return `No puede superar ${errors['maxlength'].requiredLength} caracteres.`;
    }
    if (errors['minlength']) {
      return `Debe tener al menos ${errors['minlength'].requiredLength} caracteres.`;
    }
    // Política única de contraseñas (core/utils/password-policy). El error trae
    // ya redactado qué requisito falta; `pattern` solo permitía decir "formato
    // inválido", dejando al usuario adivinar.
    if (errors['passwordPolicy']) {
      return (
        errors['passwordPolicy'].message ?? 'La contraseña no cumple la política.'
      );
    }
    if (errors['minLength']) {
      return `La contraseña debe tener al menos ${errors['minLength'].requiredLength} caracteres.`;
    }
    if (errors['uppercase']) {
      return 'La contraseña debe contener al menos una letra mayúscula.';
    }
    if (errors['specialChar']) {
      return 'La contraseña debe contener al menos un carácter especial.';
    }
    if (errors['pattern']) {
      if (this.type() === 'tel') {
        return 'Solo se permiten números y los símbolos + # * ( ) -';
      }
      return 'El formato es inválido.';
    }
    if (errors['min']) {
      const min = errors['min'].min;
      // Validators.min(0) only fails for NEGATIVE values — 0 itself is valid —
      // so "debe ser mayor a 0" would tell the user to avoid a value the form
      // actually accepts.
      if (min === 0) {
        return 'No puede ser negativo.';
      }
      // A small positive minimum is the repo's idiom for "must be greater than
      // zero" (e.g. Validators.min(0.01) on money and quantity fields), where
      // echoing the raw bound reads worse than the intent.
      if (min > 0 && min < 1) {
        return 'Debe ser mayor a 0.';
      }
      return `El valor mínimo es ${min}.`;
    }
    if (errors['max']) {
      return `El valor máximo es ${errors['max'].max}.`;
    }

    // Mensaje que el BACKEND redactó para ESTE campo.
    //
    // Lo pone `applyBackendValidationErrors` a partir de
    // `details.validationErrors` del `ValidationPipe` global. Va antes del mapa
    // DIAN y del genérico porque es el único texto que conoce el dato real: la
    // clave técnica de 38 caracteres se rechazó con «El valor es inválido.»
    // mientras el backend ya había escrito cuántos caracteres se capturaron y
    // dónde está la correcta. Se lee por clave literal —y no importando la
    // constante— para no acoplar un componente compartido a un módulo privado.
    const backendValidation = errors['backendValidation'];
    if (typeof backendValidation === 'string' && backendValidation.trim()) {
      return backendValidation;
    }

    // Claves de los validadores DIAN, leídas del mapa COMPARTIDO.
    //
    // Sin esto caían al genérico de abajo, y «El valor es inválido» sobre un
    // `software_id` no le dice a nadie que ese identificador es el UUID del correo
    // de habilitación. Un formulario que bloquea el botón sin explicar por qué es
    // peor que uno que no valida: el usuario no sabe qué corregir.
    //
    // Se resuelve por mapa y no con un `if` por clave para que añadir un validador
    // DIAN nuevo no exija tocar este componente.
    for (const key of Object.keys(errors)) {
      const dianMessage = DIAN_VALIDATION_MESSAGES[key];
      if (dianMessage) return dianMessage;
    }

    // Fallback para otros errores
    return 'El valor es inválido.';
  }

  onInput(event: Event): void {
    const target = event.target as HTMLInputElement;

    if (this.currency()) {
      const cursorPos = target.selectionStart ?? 0;
      const oldValue = target.value;
      const sanitized = this.currencySanitize(oldValue);
      const formatted = this.currencyFormatLive(sanitized);
      const newCursorPos = this.currencyAdjustCursor(
        oldValue,
        formatted,
        cursorPos,
      );

      this.value.set(formatted);
      target.value = formatted;
      target.setSelectionRange(newCursorPos, newCursorPos);

      this.currencyRawValue = this.currencyParse(sanitized);
      this.onChange(this.currencyRawValue);
      this.inputChange.emit(this.currencyEmitPayload());
      return;
    }

    if (this.type() === 'tel') {
      target.value = target.value.replace(/[^\d+#*\s()-]/g, '');
    }
    this.value.set(target.value);
    this.onChange(this.value());
    this.inputChange.emit(this.value());
  }

  onBlur(): void {
    if (this.currency()) {
      this.isCurrencyFocused = false;
      const formatted = this.currencyFormatForDisplay(this.currencyRawValue);
      this.value.set(formatted);
      const inputRef = this.inputRef();
      if (inputRef?.nativeElement) {
        inputRef.nativeElement.value = formatted;
      }
    }
    this.onTouched();
    // TODO: The 'emit' function requires a mandatory void argument
    this.inputBlur.emit();
  }

  onFocus(): void {
    if (this.currency()) {
      this.isCurrencyFocused = true;
    }
    // TODO: The 'emit' function requires a mandatory void argument
    this.inputFocus.emit();
  }

  onSuffixClick(): void {
    if (this.suffixClickable() && !this.isDisabled()) {
      // TODO: The 'emit' function requires a mandatory void argument
      this.suffixClick.emit();
    }
  }

  // Password visibility toggle
  get actualInputType(): InputType {
    if (this.currency()) {
      return 'text';
    }
    const type = this.type();
    if (type === 'password' && this.showPassword()) {
      return 'text';
    }
    return type;
  }

  togglePasswordVisibility(): void {
    if (!this.isDisabled()) {
      this.showPassword.set(!this.showPassword());
    }
  }

  /**
   * Native `maxlength` attribute (number of characters). The form
   * typically also enforces this server-side and with a Validators
   * binding, so this is just a belt-and-suspenders UX guard.
   */
  resolvedMaxLength(): number | null {
    return this.maxlength();
  }

  // =========================================================================
  // Currency formatting methods
  // =========================================================================

  onKeydown(event: KeyboardEvent): void {
    if (!this.currency()) return;

    const { decimal } = this.currencyGetSeparators();

    // Always allow: navigation, selection, clipboard
    const allowedKeys = [
      'Backspace',
      'Delete',
      'Tab',
      'Escape',
      'Enter',
      'ArrowLeft',
      'ArrowRight',
      'ArrowUp',
      'ArrowDown',
      'Home',
      'End',
    ];
    if (allowedKeys.includes(event.key)) return;
    if (event.ctrlKey || event.metaKey) return;

    // Allow digits (no restriction during typing — decimals enforced on blur)
    if (event.key >= '0' && event.key <= '9') return;

    // Allow minus at position 0 if allowed
    if (event.key === '-' && this.allowNegative()) {
      const input = event.target as HTMLInputElement;
      if ((input.selectionStart ?? 0) === 0 && !input.value.includes('-'))
        return;
    }

    const { thousands } = this.currencyGetSeparators();

    // Thousands separator key → allow (will be stripped by sanitize)
    if (event.key === thousands) return;

    // Decimal separator: allow '.' or ',' if it's NOT the thousands separator and no decimal exists yet
    if (event.key === '.' || event.key === ',') {
      if (event.key !== thousands) {
        const input = event.target as HTMLInputElement;
        if (!input.value.includes(decimal)) return;
      }
    }

    event.preventDefault();
  }

  onPaste(event: ClipboardEvent): void {
    if (!this.currency()) return;
    event.preventDefault();
    const pasted = event.clipboardData?.getData('text') || '';
    const input = event.target as HTMLInputElement;
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? 0;
    const current = input.value;

    // Insert pasted text and process through sanitize/format
    const merged = current.slice(0, start) + pasted + current.slice(end);
    const sanitized = this.currencySanitize(merged);
    const formatted = this.currencyFormatLive(sanitized);

    this.value.set(formatted);
    input.value = formatted;
    this.currencyRawValue = this.currencyParse(sanitized);
    this.onChange(this.currencyRawValue);
    this.inputChange.emit(this.currencyEmitPayload());
  }

  /**
   * Carga de `inputChange` en modo `currency`: el número canónico serializado.
   *
   * `String(1500000)` → `"1500000"`, que `Number(...)` revierte sin pérdida en
   * cualquier `format_style`. El campo vacío emite `''` para que el consumidor
   * distinguir "sin valor" siga siendo trivial (`$event === ''`).
   */
  private currencyEmitPayload(): string {
    return this.currencyRawValue === null ? '' : String(this.currencyRawValue);
  }

  private currencyGetSeparators(): { thousands: string; decimal: string } {
    const style = this.currencyService.currencyFormatStyle();
    switch (style) {
      case 'dot_comma':
        return { thousands: '.', decimal: ',' };
      case 'space_comma':
        return { thousands: '\u00A0', decimal: ',' };
      case 'comma_dot':
      default:
        return { thousands: ',', decimal: '.' };
    }
  }

  private currencyGetDecimals(): number {
    return this.currencyDecimals() ?? this.currencyService.currencyDecimals();
  }

  private currencyFormatForDisplay(value: number | null): string {
    if (value === null || value === undefined) return '';
    const { thousands, decimal } = this.currencyGetSeparators();
    const decimals = this.currencyGetDecimals();
    const isNegative = value < 0;
    const absValue = Math.abs(value);
    const fixed = absValue.toFixed(decimals);
    const [intPart, decPart] = fixed.split('.');
    const withThousands = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, thousands);
    let result =
      decimals > 0 ? `${withThousands}${decimal}${decPart}` : withThousands;
    if (isNegative) result = '-' + result;
    return result;
  }

  private currencyFormatLive(sanitized: string): string {
    if (!sanitized || sanitized === '-') return sanitized;
    const { thousands, decimal } = this.currencyGetSeparators();
    const isNegative = sanitized.startsWith('-');
    let value = isNegative ? sanitized.slice(1) : sanitized;

    const decIndex = value.indexOf(decimal);
    let intPart: string;
    let decPart: string | null = null;

    if (decIndex !== -1) {
      intPart = value.slice(0, decIndex);
      decPart = value.slice(decIndex + 1);
    } else {
      intPart = value;
    }

    intPart = intPart.replace(/^0+(?=\d)/, '');
    if (intPart === '') intPart = '0';
    intPart = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, thousands);

    let result = intPart;
    if (decPart !== null) {
      result += decimal + decPart;
    }
    if (isNegative) result = '-' + result;
    return result;
  }

  private currencyParse(displayValue: string): number | null {
    if (!displayValue || displayValue.trim() === '' || displayValue === '-')
      return null;
    const { thousands, decimal } = this.currencyGetSeparators();
    let cleaned = displayValue;
    const thousandsRegex = new RegExp(this.escapeRegex(thousands), 'g');
    cleaned = cleaned.replace(thousandsRegex, '');
    if (decimal !== '.') {
      cleaned = cleaned.replace(decimal, '.');
    }
    const num = parseFloat(cleaned);
    return isNaN(num) ? null : num;
  }

  private currencySanitize(value: string): string {
    const { thousands, decimal } = this.currencyGetSeparators();
    let result = '';
    let hasDecimal = false;

    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (ch >= '0' && ch <= '9') {
        result += ch;
      } else if (ch === '-' && i === 0 && this.allowNegative()) {
        result += ch;
      } else if (ch === thousands || ch === '\u00A0') {
        // Thousands separator → skip (added automatically by formatLive)
        continue;
      } else if ((ch === decimal || ch === '.' || ch === ',') && !hasDecimal) {
        // Any remaining '.' or ',' that isn't the thousands separator → decimal
        result += decimal;
        hasDecimal = true;
      }
    }
    return result;
  }

  private currencyAdjustCursor(
    oldValue: string,
    newValue: string,
    oldCursor: number,
  ): number {
    const { thousands } = this.currencyGetSeparators();
    let contentCharsBefore = 0;
    for (let i = 0; i < oldCursor; i++) {
      if (oldValue[i] !== thousands && oldValue[i] !== '\u00A0') {
        contentCharsBefore++;
      }
    }
    let newCursor = 0;
    let counted = 0;
    for (let i = 0; i < newValue.length; i++) {
      if (counted >= contentCharsBefore) break;
      newCursor = i + 1;
      if (newValue[i] !== thousands && newValue[i] !== '\u00A0') {
        counted++;
      }
    }
    return newCursor;
  }

  private escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
}
