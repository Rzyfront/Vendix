import { Component, input, output, signal, computed } from '@angular/core';


export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'outline'
  | 'outline-secondary'
  | 'outline-danger'
  | 'outline-warning'
  | 'outline-success'
  | 'ghost'
  | 'danger'
  | 'success'
  /** Acción de IA: gradiente + glow + shimmer al hover (Vendix AI Style). */
  | 'ai';
export type ButtonSize = 'xsm' | 'sm' | 'md' | 'lg';
/** Lado del texto en que va el ícono proyectado con `slot="icon"`. */
export type ButtonIconPosition = 'left' | 'right';

@Component({
  selector: 'app-button',
  standalone: true,
  imports: [],
  host: {
    '[class.icon-only-mobile]': 'iconOnlyMobile()',
    '[class.w-full]': 'fullWidth()',
    '[class.icon-right]': "iconPosition() === 'right'",
  },
  template: `
    <button
      [type]="type()"
      [attr.form]="form()"
      [attr.aria-label]="ariaLabel() || null"
      [attr.title]="ariaLabel() || null"
      [attr.aria-pressed]="ariaPressed() ?? null"
      [disabled]="disabled() || loading()"
      [class]="buttonClasses"
      (click)="handleClick($event)"
      >
      <div class="btn-content">
        <!-- Loading spinner -->
        @if (loading()) {
          <svg
            class="animate-spin h-4 w-4 flex-shrink-0"
            fill="none"
            viewBox="0 0 24 24"
            >
            <circle
              class="opacity-25"
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              stroke-width="4"
            ></circle>
            <path
              class="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
            ></path>
          </svg>
        }
        <span class="btn-icon flex-shrink-0"><ng-content select="[slot=icon]"></ng-content></span>
        <span class="btn-text" [class.sr-only]="loading() && !showTextWhileLoading()">
          <ng-content></ng-content>
        </span>
      </div>
    </button>
    `,
  styles: [
    `
      :host {
        display: inline-flex;
        min-width: 0; /* Permite que el host se achique */
        max-width: 100%;
      }

      /* Contenido del botón - adaptativo */
      /* Texto e icono SIEMPRE en una sola línea (sin salto): la altura queda
         la del tamaño (h-8/h-9 en sm) aunque el ancho apriete. */
      .btn-content {
        display: flex;
        flex-wrap: nowrap;
        white-space: nowrap;
        align-items: center;
        justify-content: center;
        gap: 0.375rem;
        min-width: 0; /* Permite que el contenido se achique */
        max-width: 100%;
        overflow: hidden;
      }

      /* Texto del botón - truncable */
      .btn-text {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
      }

      /* Icono del botón - no se achica */
      .btn-icon {
        display: inline-flex;
        flex-shrink: 0;
      }

      /* iconPosition="right": el ícono va después del texto (y del spinner). */
      :host.icon-right .btn-icon {
        order: 1;
      }

      /* Red de seguridad: un <app-icon> metido en el texto (sin slot="icon")
         no puede partir el botón en dos líneas. El svg de lucide es block
         (preflight de Tailwind) y, dentro de un inline, fuerza un salto; como
         inline-flex se queda en la misma línea que el texto. Solo afecta a
         app-icon: el contenido multilínea a propósito no cambia. */
      .btn-text ::ng-deep app-icon {
        display: inline-flex;
        vertical-align: middle;
      }

      .btn-icon:empty {
        display: none;
      }

      .btn-text:empty {
        display: none;
      }

      /* Icon-only on mobile: oculta el texto y elimina el gap */
      :host.icon-only-mobile .btn-content {
        gap: 0;
      }

      :host.icon-only-mobile .btn-text {
        display: none;
      }

      @media (min-width: 768px) {
        :host.icon-only-mobile .btn-content {
          gap: 0.375rem;
        }

        :host.icon-only-mobile .btn-text {
          display: block;
        }
      }

      /* Colored glow shadows - POS style */
      .btn-shadow-primary {
        box-shadow: var(--vx-btn-shadow, 0 4px 12px rgba(var(--color-primary-rgb), 0.3));
      }

      .btn-shadow-secondary {
        box-shadow: var(--vx-btn-shadow, 0 4px 12px rgba(var(--color-secondary-rgb), 0.3));
      }

      .btn-shadow-danger {
        box-shadow: var(--vx-btn-shadow, 0 4px 12px rgba(var(--color-destructive-rgb), 0.3));
      }

      .btn-shadow-success {
        box-shadow: var(--vx-btn-shadow, 0 4px 12px rgba(var(--color-success-rgb), 0.3));
      }

      .btn-shadow-warning {
        box-shadow: var(--vx-btn-shadow, 0 4px 12px rgba(var(--color-warning-rgb), 0.3));
      }

      /* ── Outline: "hover filled" ──
         Reposo: borde al 50 % + texto del color, fondo transparente.
         Hover (no deshabilitado): fondo RELLENO del color y texto contrastado,
         igual que la variante sólida equivalente. Cada variante sólo declara su
         terna de tokens; el comportamiento vive una vez en .btn-outline-fill.
         El texto se cambia aquí y no con una clase hover:text-* porque esta
         regla (clase + :hover + :not + atributo de encapsulación) le gana a la
         clase base text-[var(--color-*)] y a un hover:bg-* de customClasses; el
         icono proyectado hereda currentColor y cambia con el texto. Quien pase
         utilidades con !important en customClasses conserva su look. */
      .btn-outline-border {
        --btn-outline-rgb: var(--color-primary-rgb);
        --btn-outline-fill: var(--color-primary);
        --btn-outline-text: var(--vx-primary-text, var(--color-primary));
        --btn-outline-on: var(--color-text-on-primary);
      }

      .btn-outline-secondary-border {
        --btn-outline-rgb: var(--color-secondary-rgb);
        --btn-outline-fill: var(--color-secondary);
        --btn-outline-text: var(--vx-secondary-text, var(--color-secondary));
        --btn-outline-on: var(--vx-on-secondary, var(--color-text-on-primary));
      }

      .btn-outline-danger-border {
        --btn-outline-rgb: var(--vx-danger-line-rgb, var(--color-destructive-rgb));
        --btn-outline-fill: var(--vx-danger-fill, var(--color-destructive));
        --btn-outline-text: var(--vx-danger-text, var(--color-destructive));
        --btn-outline-on: var(--vx-on-semantic, var(--color-text-on-primary));
      }

      /* Naranja claro: el blanco no llega a contraste legible, va texto oscuro. */
      .btn-outline-warning-border {
        --btn-outline-rgb: var(--color-warning-rgb);
        --btn-outline-fill: var(--color-warning);
        --btn-outline-text: var(--vx-warning-text, var(--color-warning));
        --btn-outline-on: var(--color-text-on-warning, #1c1917);
      }

      .btn-outline-success-border {
        --btn-outline-rgb: var(--color-success-rgb);
        --btn-outline-fill: var(--vx-success-fill, var(--color-success));
        --btn-outline-text: var(--vx-success-text, var(--color-success));
        --btn-outline-on: var(--vx-on-semantic, var(--color-text-on-primary));
      }

      /* Sin background en reposo a propósito: el fondo por defecto ya es
         transparente y fijarlo aquí pisaría un bg-* legítimo de customClasses
         (p. ej. los botones de icono de toolbar con bg-surface). */
      .btn-outline-fill {
        border: 1px solid rgba(var(--btn-outline-rgb), 0.5);
      }

      .btn-outline-fill:hover:not(:disabled) {
        background-color: var(--btn-outline-fill);
        border-color: var(--btn-outline-fill);
        color: var(--btn-outline-on);
      }

      .btn-outline-fill:focus-visible {
        border-color: var(--btn-outline-fill);
      }
    `,
  ],
})
export class ButtonComponent {
  readonly variant = input<ButtonVariant>('primary');
  readonly size = input<ButtonSize>('md');
  readonly type = input<'button' | 'submit' | 'reset'>('button');
  readonly form = input<string>();
  readonly disabled = input(false);
  readonly loadingInput = input(false, { alias: 'loading' });
  private readonly internalLoading = signal(false);
  readonly loading = computed(() => this.loadingInput() || this.internalLoading());
  readonly showTextWhileLoading = input(false);
  readonly fullWidth = input(false);
  readonly iconOnlyMobile = input(false);
  readonly customClasses = input('');
  /**
   * Lado del ícono (`slot="icon"`) respecto al texto. Por defecto a la
   * izquierda, como siempre; `'right'` para flechas de «Siguiente», «Ver todas»…
   */
  readonly iconPosition = input<ButtonIconPosition>('left');
  /**
   * Nombre accesible del botón, para los que sólo llevan icono.
   *
   * Va en el `<button>` interno y no en el host: `aria-label` sobre
   * `<app-button>` cae en un `div`, que no es el elemento que el lector de
   * pantalla anuncia — el botón quedaría sin nombre igual. Se refleja también en
   * `title`, que es lo que ve quien usa ratón.
   *
   * `|| null` para no emitir `aria-label=""` cuando no se pasa: una cadena vacía
   * BORRA el nombre accesible que el propio texto del botón ya daba.
   */
  readonly ariaLabel = input('');
  /** Toggle state announced by assistive technology on the actual button. */
  readonly ariaPressed = input<boolean | null>();

  readonly clicked = output<Event>();

  get buttonClasses(): string {
    const baseClasses = [
      // Marcas que lee src/styles/ui-volume.scss (QUI-1340).
      'vx-btn',
      'font-semibold',
      'rounded-xl',
      'transition-all',
      'duration-200',
      'focus:outline-none',
      'focus:ring-2',
      'focus:ring-offset-2',
      'disabled:opacity-40',
      'disabled:cursor-not-allowed',
      'active:scale-[0.97]',
      'relative',
      'inline-flex',
      'items-center',
      'justify-center',
      // Clases para adaptabilidad - permite que el botón se achique
      'min-w-0',
      'max-w-full',
      'overflow-hidden',
    ];

    // Size classes - mobile-first con alturas consistentes con inputs y selectors
    // El dueño pidió un escalón más denso en móvil: `md` y `lg` ahora usan
    // bajo `sm:` (640px) la misma métrica que antes tenía `sm`. La métrica
    // desktop (desde `sm:`) NO cambió — sigue siendo la de siempre.
    const sizeClasses = {
      xsm: ['h-7', 'px-2', 'text-xs'], // 28px - extra small
      sm: ['h-8', 'px-2.5', 'text-sm', 'sm:h-9', 'sm:px-3'], // 32px móvil → 36px desktop
      md: ['h-8', 'px-2.5', 'text-sm', 'sm:h-11', 'sm:px-4', 'sm:text-base'], // 32px móvil → 44px desktop (desktop sin cambios)
      lg: ['h-10', 'px-3', 'text-sm', 'sm:h-[3.25rem]', 'sm:px-6', 'sm:text-lg'], // 40px móvil → 52px desktop (desktop sin cambios)
    };

    // Variant classes — POS-inspired style
    const variantClasses = {
      primary: [
        'vx-btn--solid',
        'bg-[var(--color-primary)]',
        'hover:brightness-110',
        'text-[var(--color-text-on-primary)]',
        'focus:ring-[var(--color-primary)]/50',
        'btn-shadow-primary',
      ],
      secondary: [
        'vx-btn--solid',
        'bg-[var(--color-secondary)]',
        'hover:brightness-110',
        'text-[var(--color-text-on-secondary)]',
        'focus:ring-[var(--color-secondary)]/50',
        'btn-shadow-secondary',
      ],
      outline: [
        'vx-btn--outline',
        'btn-outline-border',
        'btn-outline-fill',
        'text-[color:var(--btn-outline-text)]',
        'focus:ring-[var(--color-primary)]/50',
      ],
      'outline-secondary': [
        'vx-btn--outline',
        'btn-outline-secondary-border',
        'btn-outline-fill',
        'text-[color:var(--btn-outline-text)]',
        'focus:ring-[var(--color-secondary)]/50',
      ],
      'outline-danger': [
        'vx-btn--outline',
        'btn-outline-danger-border',
        'btn-outline-fill',
        'text-[color:var(--btn-outline-text)]',
        'focus:ring-[var(--color-destructive)]/50',
      ],
      'outline-warning': [
        'vx-btn--outline',
        'btn-outline-warning-border',
        'btn-outline-fill',
        'text-[color:var(--btn-outline-text)]',
        'focus:ring-orange-500/50',
      ],
      'outline-success': [
        'vx-btn--outline',
        'btn-outline-success-border',
        'btn-outline-fill',
        'text-[color:var(--btn-outline-text)]',
        'focus:ring-[var(--color-success)]/50',
      ],
      ghost: [
        'vx-btn--ghost',
        'text-[var(--color-text-primary)]',
        'hover:bg-[var(--color-background)]',
        'focus:ring-[var(--color-border)]',
      ],
      danger: [
        'vx-btn--solid',
        'bg-[var(--vx-danger-fill,var(--color-destructive))]',
        'hover:brightness-[var(--vx-semantic-hover,1.1)]',
        'text-[color:var(--vx-on-semantic,var(--color-text-on-primary))]',
        'focus:ring-[var(--color-destructive)]/50',
        'btn-shadow-danger',
      ],
      success: [
        'vx-btn--solid',
        'bg-[var(--vx-success-fill,var(--color-success))]',
        'hover:brightness-[var(--vx-semantic-hover,1.1)]',
        'text-[color:var(--vx-on-semantic,var(--color-text-on-primary))]',
        'focus:ring-[var(--color-success)]/50',
        'btn-shadow-success',
      ],
      // Estilo global `vx-ai-button` (src/styles/vendix-ai-style.scss, skill
      // vendix-ai-style): gradiente, glow y shimmer al hover; respeta
      // prefers-reduced-motion. No lleva clases bg-/text- de Tailwind porque
      // la clase global ya fija fondo y color.
      ai: [
        'vx-ai-button',
        'focus:ring-[var(--color-primary)]/50',
      ],
    };

    // Width classes
    const widthClasses = this.fullWidth() ? ['w-full'] : [];

    const classes = [
      ...baseClasses,
      ...sizeClasses[this.size()],
      ...variantClasses[this.variant()],
      ...widthClasses,
    ];

    const customClasses = this.customClasses();
    if (customClasses) {
      classes.push(customClasses);
    }

    return classes.join(' ');
  }

  handleClick(event: Event): void {
    if (!this.disabled() && !this.loading()) {
      this.clicked.emit(event);
    }
  }
}
