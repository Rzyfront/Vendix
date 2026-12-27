import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  linkedSignal,
  signal,
} from '@angular/core';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ExpenseReceiptKind } from '../../interfaces/expense.interface';

export type ExpenseReceiptTone = 'attached' | 'missing' | 'warning';

/**
 * Tarjeta del comprobante de un gasto: miniatura o ícono según el tipo, nombre
 * y estado. Los botones los pone quien la usa.
 */
@Component({
  selector: 'vendix-expense-receipt-card',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div
      class="flex flex-col sm:flex-row sm:items-center gap-3 p-3 rounded-2xl border"
      [class]="toneClasses()"
      [attr.data-tone]="tone()"
      data-testid="expense-receipt-card"
    >
      <div class="flex items-center gap-3 min-w-0 flex-1">
        @if (thumb(); as src) {
          <img
            [src]="src"
            alt=""
            class="h-16 w-16 shrink-0 rounded-xl border border-border bg-surface object-cover"
            (error)="thumbFailed.set(true)"
          />
        } @else {
          <span
            class="h-16 w-16 shrink-0 inline-flex items-center justify-center rounded-xl border border-border bg-surface"
          >
            <app-icon [name]="icon()" [size]="28" />
          </span>
        }
        <div class="min-w-0">
          <p class="text-xs font-semibold text-text-secondary">Comprobante</p>
          <p class="text-sm font-semibold text-text-primary line-clamp-2 break-words" [title]="title()">
            {{ title() }}
          </p>
          @if (hint()) {
            <p class="text-xs text-text-secondary">{{ hint() }}</p>
          }
        </div>
      </div>
      <ng-content></ng-content>
    </div>
  `,
})
export class ExpenseReceiptCardComponent {
  readonly tone = input<ExpenseReceiptTone>('attached');
  readonly name = input('');
  readonly hint = input('');
  readonly kind = input<ExpenseReceiptKind>('other');
  readonly thumbUrl = input<string | null>(null);
  /** Archivo elegido que todavía no se sube: da nombre, tipo y miniatura. */
  readonly file = input<File | null>(null);

  private readonly fileUrl = signal<string | null>(null);
  readonly title = computed(() => this.file()?.name ?? this.name());
  private readonly effectiveKind = computed<ExpenseReceiptKind>(() => {
    const type = this.file()?.type;
    if (type === undefined) return this.kind();
    if (type.startsWith('image/')) return 'image';
    return type === 'application/pdf' ? 'pdf' : 'other';
  });
  private readonly thumbSource = computed(() =>
    this.effectiveKind() === 'image' ? (this.fileUrl() ?? this.thumbUrl()) : null,
  );
  readonly thumbFailed = linkedSignal({
    source: this.thumbSource,
    computation: () => false,
  });
  readonly thumb = computed(() => (this.thumbFailed() ? null : this.thumbSource()));
  readonly icon = computed(() => {
    if (this.tone() !== 'attached') return 'alert-triangle';
    return { image: 'image', pdf: 'file-text', other: 'paperclip' }[this.effectiveKind()];
  });
  readonly toneClasses = computed(() =>
    this.tone() === 'attached'
      ? 'border-primary/25 bg-primary/5 text-primary'
      : 'border-warning/25 bg-warning/10 text-warning',
  );

  constructor() {
    effect((onCleanup) => {
      const file = this.file();
      if (!file?.type.startsWith('image/')) {
        this.fileUrl.set(null);
        return;
      }
      const url = URL.createObjectURL(file);
      this.fileUrl.set(url);
      onCleanup(() => URL.revokeObjectURL(url));
    });
  }
}
