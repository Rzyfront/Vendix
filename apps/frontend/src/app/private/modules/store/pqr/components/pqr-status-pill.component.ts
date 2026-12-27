import { Component, input, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { PqrStatus } from '../../../../../shared/services/pqr.service';

/**
 * Compact pill that renders a PQR status with a consistent color scheme.
 * Color palette is hand-picked to match Vendix's design tokens (slate / amber
 * / emerald / rose) without depending on Tailwind classes.
 */
@Component({
  selector: 'app-pqr-status-pill',
  standalone: true,
  imports: [CommonModule],
  template: `
    <span class="pqr-status-pill" [attr.data-status]="status()">
      {{ label() }}
    </span>
  `,
  styles: [
    `
      .pqr-status-pill {
        display: inline-flex;
        align-items: center;
        padding: 0.125rem 0.625rem;
        border-radius: 9999px;
        font-size: 0.7rem;
        font-weight: 600;
        line-height: 1.4;
        letter-spacing: 0.02em;
        text-transform: uppercase;
      }
      .pqr-status-pill[data-status='NEW'] {
        background: var(--color-warning-100, #fef3c7);
        color: var(--dark-ink-warning, #92400e);
      }
      .pqr-status-pill[data-status='OPEN'],
      .pqr-status-pill[data-status='IN_PROGRESS'] {
        background: var(--color-info-100, #dbeafe);
        color: var(--dark-ink-info, #1e40af);
      }
      .pqr-status-pill[data-status='WAITING_RESPONSE'] {
        background: var(--color-violet-100, #ede9fe);
        color: var(--dark-ink-tint, #5b21b6);
      }
      .pqr-status-pill[data-status='RESOLVED'] {
        background: #d1fae5;
        color: #065f46;
      }
      .pqr-status-pill[data-status='CLOSED'] {
        background: var(--color-neutral-200);
        color: var(--dark-ink, #374151);
      }
      .pqr-status-pill[data-status='REOPENED'] {
        background: var(--color-error-100, #fee2e2);
        color: var(--dark-ink-error, #991b1b);
      }
    `,
  ],
})
export class PqrStatusPillComponent {
  readonly status = input.required<PqrStatus>();

  readonly label = computed(() => {
    switch (this.status()) {
      case 'NEW':
        return 'Nuevo';
      case 'OPEN':
        return 'Abierto';
      case 'IN_PROGRESS':
        return 'En progreso';
      case 'WAITING_RESPONSE':
        return 'Esperando respuesta';
      case 'RESOLVED':
        return 'Respondida';
      case 'CLOSED':
        return 'Cerrada';
      case 'REOPENED':
        return 'Reabierta';
      default:
        return this.status();
    }
  });
}