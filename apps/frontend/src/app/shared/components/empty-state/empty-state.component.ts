import { Component, computed, input, output } from '@angular/core';
import { NgStyle } from '@angular/common';
import { RouterLink } from '@angular/router';

import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';

@Component({
  selector: 'app-empty-state',
  standalone: true,
  imports: [NgStyle, RouterLink, ButtonComponent, IconComponent],
  template: `
    <div
      class="empty-state-container"
      [class.empty-state--sm]="size() === 'sm'"
      [class.empty-state--xsm]="size() === 'xsm'"
    >
      <div class="empty-state-icon" [ngStyle]="iconBgStyle">
        <app-icon
          [name]="effectiveIcon()"
          [size]="size() === 'xsm' ? 24 : size() === 'sm' ? 32 : 48"
          class="empty-state-icon-svg"
          [ngStyle]="iconColorStyle"
        ></app-icon>
      </div>

      <h3 class="empty-state-title">{{ effectiveTitle() }}</h3>

      @if (effectiveDescription()) {
        <p class="empty-state-description">{{ effectiveDescription() }}</p>
      }

      @if (supportRequestId(); as supportId) {
        <p class="empty-state-support" data-testid="empty-state-support">
          Si el problema continúa, comparte este número con soporte:
          <strong>{{ supportId }}</strong>
        </p>
      }

      @if (
        (mode() === 'empty' &&
          (showActionButton() ||
            showRefreshButton() ||
            showClearFilters() ||
            secondaryActionText() ||
            linkLabel())) ||
        mode() === 'filtered' ||
        mode() === 'error'
      ) {
        <div class="empty-state-actions">
          @if (mode() === 'error') {
            <app-button variant="primary" size="sm" (clicked)="retry.emit()">
              <app-icon name="refresh-cw" [size]="16" slot="icon"></app-icon>
              Reintentar
            </app-button>
          }
          @if (mode() === 'filtered') {
            <app-button
              variant="outline"
              size="sm"
              (clicked)="clearFilters.emit()"
            >
              <app-icon name="x" [size]="16" slot="icon"></app-icon>
              Limpiar filtros
            </app-button>
          }
          @if (mode() === 'empty' && showActionButton() && actionButtonText()) {
            <app-button
              variant="primary"
              size="sm"
              (clicked)="actionClick.emit()"
            >
              @if (actionButtonIcon()) {
                <app-icon
                  [name]="actionButtonIcon()"
                  [size]="16"
                  slot="icon"
                ></app-icon>
              }
              {{ actionButtonText() }}
            </app-button>
          }
          @if (mode() === 'empty' && secondaryActionText()) {
            <app-button
              variant="outline"
              size="sm"
              (clicked)="secondaryActionClick.emit()"
            >
              {{ secondaryActionText() }}
            </app-button>
          }
          @if (mode() === 'empty' && linkLabel() && linkRoute()) {
            <a class="empty-state-link" [routerLink]="linkRoute()">{{
              linkLabel()
            }}</a>
          }
          @if (mode() === 'empty' && showRefreshButton()) {
            <app-button
              variant="outline"
              size="sm"
              (clicked)="refreshClick.emit()"
            >
              <app-icon name="refresh-cw" [size]="16" slot="icon" ></app-icon>
              Actualizar
            </app-button>
          }
          @if (mode() === 'empty' && showClearFilters()) {
            <app-button
              variant="outline"
              size="sm"
              (clicked)="clearFiltersClick.emit()"
            >
              <app-icon name="x" [size]="16" slot="icon" ></app-icon>
              Limpiar Filtros
            </app-button>
          }
        </div>
      }
    </div>
  `,
  styles: [
    `
      :host {
        display: flex;
        height: 100%;
      }

      .empty-state-container {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        flex: 1;
        padding: 3rem 1rem;
        text-align: center;
      }

      .empty-state-icon {
        width: 6rem;
        height: 6rem;
        border-radius: 50%;
        /* Los grises de Tailwind estaban clavados y NADA los movía: el círculo
           salía gris claro sobre superficie teñida (monocromo) y gris claro sobre
           superficie oscura (dark). Los pasos 100/200 de la escala neutral son
           exactamente estos dos valores en el tema base, así que en default no
           cambia nada y en los demás modos/presets el círculo sigue a la familia. */
        background: linear-gradient(
          135deg,
          var(--color-neutral-100) 0%,
          var(--color-neutral-200) 100%
        );
        display: flex;
        align-items: center;
        justify-content: center;
        margin-bottom: 1.5rem;
      }

      .empty-state-icon-svg {
        color: var(--color-neutral-400);
      }

      .empty-state-title {
        font-size: 1.25rem;
        font-weight: 600;
        color: var(--color-text-primary, #111827);
        margin-bottom: 0.5rem;
      }

      .empty-state-description {
        color: var(--color-text-secondary, #6b7280);
        max-width: 28rem;
        margin-bottom: 1.5rem;
        line-height: 1.5;
      }

      .empty-state-support {
        color: var(--color-text-secondary, #6b7280);
        font-size: 0.75rem;
        margin-bottom: 1rem;
      }

      .empty-state-link {
        color: var(--vx-primary-text, var(--color-primary));
        font-size: 0.875rem;
        font-weight: 600;
        text-decoration: underline;
        text-underline-offset: 2px;
      }

      .empty-state-actions {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
        align-items: center;

        @media (min-width: 640px) {
          flex-direction: row;
        }
      }

      /* Size: sm */
      .empty-state--sm {
        padding: 1.5rem 1rem;
      }

      .empty-state--sm .empty-state-icon {
        width: 3.5rem;
        height: 3.5rem;
        margin-bottom: 0.75rem;
      }

      .empty-state--sm .empty-state-title {
        font-size: 0.875rem;
        margin-bottom: 0.25rem;
      }

      .empty-state--sm .empty-state-description {
        font-size: 0.75rem;
        margin-bottom: 1rem;
      }

      /* Size: xsm */
      .empty-state--xsm {
        padding: 1rem 0.75rem;
      }

      .empty-state--xsm .empty-state-icon {
        width: 2.5rem;
        height: 2.5rem;
        margin-bottom: 0.5rem;
      }

      .empty-state--xsm .empty-state-title {
        font-size: 0.75rem;
        margin-bottom: 0.125rem;
      }

      .empty-state--xsm .empty-state-description {
        font-size: 0.625rem;
        margin-bottom: 0.75rem;
      }
    `,
  ],
})
export class EmptyStateComponent {
  readonly size = input<'default' | 'sm' | 'xsm'>('default');
  readonly icon = input('inbox');
  readonly iconColor = input<
    'default' | 'success' | 'warning' | 'error' | 'primary'
  >('default');
  /**
   * FQ2 (RQ2.8) · Qué estado cuenta la pantalla:
   *  - `empty`: no hay registros todavía (acción para crear/configurar y enlace).
   *  - `filtered`: hay registros, pero los filtros no traen ninguno.
   *  - `error`: la carga falló; nunca se debe decir «Sin datos» si la API falló.
   */
  readonly mode = input<'empty' | 'filtered' | 'error'>('empty');
  /** Vacío = texto propio del `mode` (en `empty`: «No hay datos»). */
  readonly title = input('');
  readonly description = input<string | null>(null);
  /** `error`: número de soporte (`request_id`); se muestra si el error es 5xx o no se informa el estado. */
  readonly requestId = input<string | null>(null);
  /** `error`: estado HTTP, para mostrar el número de soporte solo en 5xx. */
  readonly errorStatus = input<number | null>(null);
  /** `empty`: acción secundaria (por ejemplo «Importar») y su salida. */
  readonly secondaryActionText = input('');
  /** `empty`: enlace de navegación (por ejemplo «Ir a configuración»). */
  readonly linkLabel = input('');
  readonly linkRoute = input<string | unknown[] | null>(null);
  readonly actionButtonText = input('Crear Nuevo');
  readonly actionButtonIcon = input<string>('');
  readonly showActionButton = input(true);
  readonly showRefreshButton = input(false);
  readonly showClearFilters = input(false);

  readonly actionClick = output<void>();
  readonly secondaryActionClick = output<void>();
  /** `error`: «Reintentar». */
  readonly retry = output<void>();
  /** `filtered`: «Limpiar filtros». */
  readonly clearFilters = output<void>();
  readonly refreshClick = output<void>();
  readonly clearFiltersClick = output<void>();

  readonly effectiveTitle = computed(() => {
    const own = this.title();
    if (own) return own;
    switch (this.mode()) {
      case 'filtered':
        return 'No hay resultados con estos filtros';
      case 'error':
        return 'No pudimos cargar los datos';
      default:
        return 'No hay datos';
    }
  });

  readonly effectiveDescription = computed(() => {
    const own = this.description();
    if (own !== null) return own;
    switch (this.mode()) {
      case 'filtered':
        return 'Prueba con otros filtros o límpialos para ver todos los registros.';
      case 'error':
        return 'Revisa tu conexión e inténtalo de nuevo.';
      default:
        return 'No se encontraron registros.';
    }
  });

  readonly effectiveIcon = computed(() => {
    const own = this.icon();
    if (own !== 'inbox') return own;
    if (this.mode() === 'error') return 'alert-triangle';
    if (this.mode() === 'filtered') return 'search-x';
    return own;
  });

  readonly supportRequestId = computed(() => {
    const id = this.requestId()?.trim();
    if (this.mode() !== 'error' || !id) return null;
    const status = this.errorStatus();
    return status === null || status >= 500 ? id : null;
  });

  private colorMap: Record<string, { bg: string; fg: string }> = {
    default: {
      // Mismos tokens que la regla CSS: el ngStyle la pisa, así que si aquí
      // quedan los hex el círculo vuelve a ser gris pase lo que pase en el SCSS.
      bg: 'linear-gradient(135deg, var(--color-neutral-100) 0%, var(--color-neutral-200) 100%)',
      fg: 'var(--color-neutral-400)',
    },
    success: {
      bg: 'var(--color-success-light, rgba(34, 197, 94, 0.1))',
      fg: 'var(--color-success, #22c55e)',
    },
    warning: {
      bg: 'var(--color-warning-light, rgba(234, 179, 8, 0.1))',
      fg: 'var(--color-warning, #eab308)',
    },
    error: {
      bg: 'var(--color-error-light, rgba(239, 68, 68, 0.1))',
      fg: 'var(--color-error, #ef4444)',
    },
    primary: {
      bg: 'var(--color-primary-light, rgba(99, 102, 241, 0.1))',
      fg: 'var(--color-primary, #6366f1)',
    },
  };

  get iconBgStyle(): Record<string, string> {
    const iconColor = this.iconColor();
    if (iconColor === 'default') return {};
    return { background: this.colorMap[iconColor].bg };
  }

  get iconColorStyle(): Record<string, string> {
    const iconColor = this.iconColor();
    if (iconColor === 'default') return {};
    return { color: this.colorMap[iconColor].fg };
  }
}
