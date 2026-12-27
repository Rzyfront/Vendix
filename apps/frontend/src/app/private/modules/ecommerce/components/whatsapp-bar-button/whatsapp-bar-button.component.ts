import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
} from '@angular/core';

import { WhatsappLogoComponent } from '../whatsapp-logo/whatsapp-logo.component';

/**
 * Botón verde de WhatsApp para la acción secundaria (`[barAction]`) de
 * `app-store-bottom-bar`: lo usan la barra del carrito («Finalizar por
 * WhatsApp») y la del checkout («Continuar por WhatsApp»). Cuadrado con el
 * ícono en celular angosto (no le quita espacio al total ni al botón
 * principal); con el rótulo «WhatsApp» desde 480 px. `label` va en
 * `aria-label`/`title`.
 */
@Component({
  selector: 'app-whatsapp-bar-button',
  standalone: true,
  imports: [WhatsappLogoComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <button
      type="button"
      class="wa-bar-button"
      [attr.data-testid]="testId()"
      [attr.aria-label]="label()"
      [title]="label()"
      [disabled]="disabled() || loading()"
      [attr.aria-busy]="loading() ? 'true' : null"
      [class.wa-bar-button--loading]="loading()"
      (click)="pressed.emit()"
    >
      @if (loading()) {
        <span class="wa-bar-button__spinner" aria-hidden="true"></span>
      } @else {
        <app-whatsapp-logo [size]="20" />
      }
      <span class="wa-bar-button__label">WhatsApp</span>
    </button>
  `,
  styles: [
    `
      /* Verde de marca de WhatsApp (tercero, no es token del tema). */
      :host {
        flex: 0 0 auto;
        display: inline-flex;
        --wa-green: #25d366;
        --wa-green-hover: #1da851;
        --wa-green-shadow: rgba(37, 211, 102, 0.25);
        --wa-on-green: var(--dark-on-fill, #fff);
      }

      .wa-bar-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-width: 48px;
        min-height: 48px;
        padding: 0 12px;
        border: 0;
        border-radius: var(--radius-lg, 12px);
        background: var(--wa-green);
        color: var(--wa-on-green);
        font: inherit;
        font-size: 15px;
        font-weight: 700;
        white-space: nowrap;
        cursor: pointer;
        box-shadow: 0 4px 12px var(--wa-green-shadow);
        transition:
          background-color 0.2s ease,
          transform 0.15s ease;
      }

      .wa-bar-button:hover:not(:disabled) {
        background: var(--wa-green-hover);
      }

      .wa-bar-button:active:not(:disabled) {
        transform: scale(0.97);
      }

      .wa-bar-button:focus-visible {
        outline: 2px solid var(--color-ring, var(--color-primary));
        outline-offset: 2px;
      }

      .wa-bar-button:disabled {
        opacity: 0.4;
        cursor: not-allowed;
        box-shadow: none;
      }

      /* En curso: se ve ocupado, no apagado como «deshabilitado». */
      .wa-bar-button--loading:disabled {
        opacity: 0.85;
        cursor: progress;
      }

      .wa-bar-button__spinner {
        width: 20px;
        height: 20px;
        border: 2px solid currentColor;
        border-right-color: transparent;
        border-radius: 50%;
        animation: wa-bar-spin 0.8s linear infinite;
      }

      @keyframes wa-bar-spin {
        to {
          transform: rotate(360deg);
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .wa-bar-button__spinner {
          animation-duration: 2.4s;
        }
      }

      .wa-bar-button__label {
        display: none;
      }

      @media (min-width: 480px) {
        .wa-bar-button__label {
          display: inline;
        }
      }

      @media (max-width: 379.98px) {
        .wa-bar-button {
          min-width: 44px;
          padding: 0 10px;
        }
      }
    `,
  ],
})
export class WhatsappBarButtonComponent {
  /** Rótulo completo para lectores de pantalla y tooltip. */
  readonly label = input.required<string>();
  readonly testId = input<string | null>(null);
  readonly disabled = input(false);
  /** Pedido en curso: spinner, `aria-busy` y sin nuevos toques. */
  readonly loading = input(false);
  readonly pressed = output<void>();
}
