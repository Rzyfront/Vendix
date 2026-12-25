import { Component, DestroyRef, OnInit, computed, inject, input } from '@angular/core';
import { AppUpdateService } from '../../../core/app-update/app-update.service';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';

/**
 * QUI-1332 — aviso «Nueva actualización disponible». No bloquea nada ni toma el foco (un lector de
 * códigos o quien escribe en el buscador del POS sigue igual).
 *  - Flotante: abajo a la izquierda en escritorio; arriba en celular y tableta, donde la barra de
 *    pago y la del carrito van abajo.
 *  - `inline`: franja dentro del diseño de la pantalla (cocina), para no tapar las tarjetas.
 *
 * Va en el paquete principal a propósito: es lo que se muestra cuando otro paquete no carga.
 */
@Component({
  selector: 'app-update-notice',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  host: { '[class.is-empty]': '!visibleNotice()' },
  template: `
    <div role="status" aria-live="polite">
      @if (visibleNotice(); as notice) {
        <section
          class="notice"
          [class.notice--inline]="inline()"
          aria-label="Actualización de Vendix"
          (mouseenter)="updates.hold(true)"
          (mouseleave)="updates.hold(false)"
          (focusin)="updates.hold(true)"
          (focusout)="updates.hold(false)"
        >
          <span class="notice__icon">
            <app-icon
              [name]="notice.kind === 'section-failed' || notice.kind === 'confirm' ? 'alert-triangle' : 'refresh-cw'"
              [size]="18"
              [class.animate-spin]="notice.kind === 'updating'"
            />
          </span>
          <div class="notice__text">
            @switch (notice.kind) {
              @case ('available') {
                <p class="notice__title">Nueva actualización disponible</p>
                <p class="notice__detail">Puedes seguir trabajando y actualizar cuando quieras.</p>
              }
              @case ('section-updated') {
                <p class="notice__title">Esta sección se actualizó, actualiza para continuar</p>
              }
              @case ('section-failed') {
                <p class="notice__title">No pudimos abrir esta sección</p>
                <p class="notice__detail">Revisa tu conexión e inténtalo de nuevo.</p>
              }
              @case ('confirm') {
                <p class="notice__title">Tienes algo sin guardar</p>
                <p class="notice__detail">Si continúas ahora se pierde: {{ notice.lost.join(', ') }}.</p>
              }
              @case ('updating') {
                <p class="notice__title">Preparando la actualización…</p>
              }
              @case ('message') {
                <p class="notice__title">{{ notice.text }}</p>
              }
            }
          </div>
          @if (notice.kind !== 'updating') {
            <button type="button" class="notice__close" aria-label="Cerrar" (click)="updates.later()">
              <app-icon name="x" [size]="16" />
            </button>
          }
          @if (notice.kind !== 'updating' && notice.kind !== 'message') {
            <div class="notice__actions">
              @switch (notice.kind) {
                @case ('available') {
                  <app-button size="sm" variant="primary" (clicked)="updates.later()">Recordarme más tarde</app-button>
                  <app-button size="sm" variant="outline" (clicked)="updates.update()">Actualizar</app-button>
                }
                @case ('section-updated') {
                  <app-button size="sm" variant="primary" (clicked)="updates.update()">Actualizar</app-button>
                }
                @case ('section-failed') {
                  <app-button size="sm" variant="primary" (clicked)="updates.retrySection()">
                    {{ notice.retried || !notice.url ? 'Recargar' : 'Reintentar' }}
                  </app-button>
                }
                @case ('confirm') {
                  <!-- En el lugar de «Actualizar» queda la opción segura: un doble clic no pierde nada. -->
                  <app-button size="sm" variant="outline" (clicked)="updates.acceptLoss()">Continuar sin guardar</app-button>
                  <app-button size="sm" variant="primary" (clicked)="updates.later()">Volver y guardar</app-button>
                }
              }
            </div>
          }
        </section>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
    }
    /* Vacío no ocupa lugar (ni el espacio entre bloques) en la pantalla que lo contiene. */
    :host(.is-empty) {
      position: absolute;
    }
    .notice {
      position: fixed;
      z-index: 9998;
      top: calc(4rem + env(safe-area-inset-top, 0px));
      left: 0.75rem;
      right: 0.75rem;
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      align-items: start;
      gap: 0.5rem 0.625rem;
      max-width: 26rem;
      margin-inline: auto;
      padding: 0.75rem;
      border: 1px solid var(--color-border);
      border-radius: 0.75rem;
      background: var(--color-surface);
      color: var(--color-text-primary);
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
      animation: notice-in 0.2s ease-out;
    }
    @media (min-width: 1024px) {
      .notice {
        top: auto;
        bottom: 1rem;
        left: 1rem;
        right: auto;
        width: 24rem;
        margin: 0;
      }
    }
    .notice--inline {
      position: static;
      width: auto;
      max-width: none;
      margin: 0 0.5rem;
      box-shadow: none;
      animation: none;
    }
    .notice__icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 2rem;
      height: 2rem;
      border-radius: 0.5rem;
      background: rgba(var(--color-primary-rgb), 0.12);
      color: var(--vx-primary-text, var(--color-primary));
    }
    .notice__text {
      align-self: center;
      min-width: 0;
    }
    .notice__title {
      margin: 0;
      font-size: 0.875rem;
      font-weight: 600;
      line-height: 1.3;
    }
    .notice__detail {
      margin: 0.125rem 0 0;
      font-size: 0.8125rem;
      line-height: 1.35;
      color: var(--color-text-primary);
      opacity: 0.72;
    }
    .notice__close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 2rem;
      height: 2rem;
      border-radius: 0.5rem;
      color: var(--color-text-primary);
      opacity: 0.6;
    }
    .notice__close:hover,
    .notice__close:focus-visible {
      opacity: 1;
      background: var(--color-surface-secondary);
    }
    .notice__actions {
      grid-column: 1 / -1;
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 0.5rem;
    }
    @media (min-width: 768px) {
      .notice--inline {
        grid-template-columns: auto minmax(0, 1fr) auto auto;
        align-items: center;
      }
      .notice--inline .notice__actions {
        grid-column: 3;
        grid-row: 1;
      }
      .notice--inline .notice__close {
        grid-column: 4;
        grid-row: 1;
      }
    }
    @keyframes notice-in {
      from {
        opacity: 0;
        transform: translateY(0.5rem);
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .notice {
        animation: none;
      }
    }
  `,
})
export class UpdateNoticeComponent implements OnInit {
  protected readonly updates = inject(AppUpdateService);
  private readonly destroyRef = inject(DestroyRef);

  /** Dentro del diseño de la pantalla en vez de flotando sobre ella. */
  readonly inline = input(false);

  protected readonly visibleNotice = computed(() =>
    this.inline() === this.updates.shownInline() ? this.updates.notice() : null,
  );

  ngOnInit(): void {
    if (this.inline()) this.destroyRef.onDestroy(this.updates.registerInlineHost());
  }
}
