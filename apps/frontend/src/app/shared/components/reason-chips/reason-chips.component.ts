import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { CANCEL_REASON_PRESETS, isReasonSelected } from '../../constants/cancel-reasons.constant';

/**
 * QUI-1308 — motivos rápidos como pastillas. Tocar una emite su texto para
 * que la pantalla llene su campo de motivo; el campo sigue siendo editable y
 * se puede escribir uno propio. La pastilla cuyo texto coincide con el campo,
 * solo o seguido de «: comentario», queda marcada.
 */
@Component({
  selector: 'app-reason-chips',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-wrap gap-2" role="group" [attr.aria-label]="label()">
      @for (reason of reasons(); track reason) {
        <button
          type="button"
          [class]="chipClass(reason)"
          [attr.aria-pressed]="isSelected(reason)"
          [disabled]="disabled()"
          (click)="picked.emit(reason)"
        >
          {{ reason }}
        </button>
      }
    </div>
  `,
})
export class ReasonChipsComponent {
  /** Motivos a ofrecer; por defecto los de cancelación. */
  readonly reasons = input<readonly string[]>(CANCEL_REASON_PRESETS);
  /** Texto actual del campo, para marcar la pastilla que coincide. */
  readonly selected = input<string | null | undefined>('');
  readonly disabled = input(false);
  readonly label = input('Motivos rápidos');

  readonly picked = output<string>();

  isSelected(reason: string): boolean {
    return isReasonSelected(this.selected(), reason);
  }

  chipClass(reason: string): string {
    const base =
      'inline-flex h-8 items-center rounded-full border px-3 text-xs font-medium transition-colors ' +
      'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ' +
      'disabled:cursor-not-allowed disabled:opacity-50';
    return this.isSelected(reason)
      ? `${base} border-primary/25 bg-primary/10 text-primary-on-tint`
      : `${base} border-border bg-surface text-text-secondary hover:bg-primary/5`;
  }
}
