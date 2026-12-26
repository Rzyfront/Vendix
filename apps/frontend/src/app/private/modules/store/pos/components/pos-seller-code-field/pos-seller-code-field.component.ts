import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  effect,
  inject,
  input,
  untracked,
  viewChild,
} from '@angular/core';

import { PosSellerCodeService } from '../../services/pos-seller-code.service';

/**
 * QUI-1284 · Campo «Código de vendedor» del cobro. Muestra de quién es el código
 * antes de cobrar. Con la función apagada no dibuja nada; en una orden guardada
 * muestra su vendedor y no vuelve a pedir el código.
 */
@Component({
  selector: 'app-pos-seller-code-field',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (seller.enabled()) {
      @if (seller.orderSellerName(); as name) {
        <p class="seller-known" data-testid="seller-known">
          Vendedor: <strong>{{ name }}</strong>
        </p>
      } @else if (seller.asks()) {
        <div class="seller-field">
          <label class="seller-label" [attr.for]="inputId">
            Código de vendedor{{ seller.required() ? '' : ' (opcional)' }}
          </label>
          <input
            #codeInput
            class="seller-input"
            type="text"
            maxlength="20"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            data-testid="seller-code-input"
            [id]="inputId"
            [value]="seller.code()"
            [disabled]="disabled()"
            [attr.aria-invalid]="seller.error() ? 'true' : null"
            [attr.aria-describedby]="inputId + '-status'"
            (input)="seller.setCode(codeInput.value)"
            (keydown.enter)="onEnter($event)"
          />
          <p
            class="seller-status"
            role="status"
            [id]="inputId + '-status'"
            [class.is-error]="!!seller.error()"
            [class.is-found]="!!seller.sellerName()"
          >
            @if (seller.error(); as error) {
              {{ error }}
            } @else if (seller.sellerName(); as name) {
              Vendedor: {{ name }}
            } @else if (seller.checking()) {
              Buscando…
            }
          </p>
        </div>
      }
    }
  `,
  styles: `
    :host(:empty) {
      display: none;
    }
    .seller-field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .seller-label {
      font-size: 13px;
      font-weight: 600;
      color: var(--color-text-primary);
    }
    .seller-input {
      width: 100%;
      min-height: 44px;
      padding: 0 12px;
      font-size: 16px;
      text-transform: uppercase;
      color: var(--color-text-primary);
      background: var(--color-surface);
      border: 1px solid var(--color-border);
      border-radius: 10px;
    }
    .seller-input:focus-visible {
      outline: 2px solid var(--color-primary);
      outline-offset: 1px;
    }
    .seller-input[aria-invalid='true'] {
      border-color: var(--color-error);
    }
    .seller-status {
      min-height: 18px;
      margin: 0;
      font-size: 13px;
      color: var(--color-text-secondary);
    }
    .seller-status.is-found {
      font-weight: 600;
      color: var(--color-text-primary);
    }
    .seller-status.is-error {
      color: var(--color-error);
    }
    .seller-known {
      margin: 0;
      font-size: 13px;
      color: var(--color-text-primary);
    }
  `,
})
export class PosSellerCodeFieldComponent {
  private static nextId = 0;

  protected readonly seller = inject(PosSellerCodeService);
  protected readonly inputId = `pos-seller-code-${PosSellerCodeFieldComponent.nextId++}`;

  /** Orden guardada que se cobra; `null` = venta nueva. */
  readonly orderId = input<number | null>(null);
  /** Aplicar la exigencia si esa orden no tiene vendedor (mesa abierta por el comensal). */
  readonly askWithoutSeller = input(false);
  readonly disabled = input(false);

  private readonly codeInput =
    viewChild<ElementRef<HTMLInputElement>>('codeInput');

  constructor() {
    effect(() => {
      const orderId = this.orderId();
      const ask = this.askWithoutSeller();
      this.seller.enabled();
      untracked(() => void this.seller.useOrder(orderId, ask));
    });
  }

  /** `true` si el campo existe y recibió el foco. */
  focus(): boolean {
    const element = this.codeInput()?.nativeElement;
    element?.focus();
    return !!element;
  }

  /**
   * El primer Enter confirma de quién es el código; con el nombre a la vista, el
   * siguiente Enter sigue al cobro como en el resto del panel.
   */
  protected onEnter(event: Event): void {
    if (this.seller.ready() && this.seller.code()) return;
    if (!this.seller.code() && !this.seller.required()) return;
    event.preventDefault();
    event.stopPropagation();
    void this.seller.confirm();
  }
}
