import { Component, computed, effect, input, output, signal } from '@angular/core';
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
} from '../../../../../../shared/components';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import {
  ReplacementDestination,
  ReturnReplacementView,
} from '../../interfaces/dispatch-note.interface';

interface DestinationChoice {
  value: ReplacementDestination;
  icon: IconName;
  title: string;
  description: string;
  available: boolean;
  message: string | null;
}

/**
 * QUI-1127 fase 2 (Rafael, 7-dic) — «Enviar reposición»: the admin picks where
 * the replacement goes. Default (and recommended): annexed to the original
 * order. Unavailable options stay visible, disabled, with their reason.
 */
@Component({
  selector: 'app-replacement-destination-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, IconComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      title="Enviar reposición"
      size="md"
    >
      <div slot="header" class="flex items-center justify-center w-10 h-10 rounded-full bg-[var(--color-background)]">
        <app-icon name="repeat" [size]="20" class="text-[var(--color-text-secondary)]"></app-icon>
      </div>

      <div class="space-y-4">
        <p class="text-[var(--fs-sm)] text-[var(--color-text-secondary)]">
          Productos de la devolución {{ replacement().return_note?.dispatch_number }}. Elija a dónde va la reposición.
        </p>

        <div class="space-y-2" role="radiogroup" aria-label="Destino de la reposición">
          @for (choice of choices(); track choice.value) {
            <label
              class="flex items-start gap-3 p-3 rounded-lg border select-none transition-colors duration-150"
              [class]="choice.available
                ? (selected() === choice.value
                    ? 'border-primary-500 bg-[var(--color-background)] cursor-pointer'
                    : 'border-[var(--color-border)] hover:bg-[var(--color-background)] cursor-pointer')
                : 'border-[var(--color-border)] opacity-60 cursor-not-allowed'"
              [attr.data-testid]="'replacement-destination-' + choice.value"
            >
              <input
                type="radio"
                name="replacement-destination"
                class="mt-1 h-4 w-4 flex-shrink-0"
                [value]="choice.value"
                [checked]="selected() === choice.value"
                [disabled]="!choice.available"
                (change)="selected.set(choice.value)"
              />
              <app-icon [name]="choice.icon" [size]="18" class="mt-0.5 flex-shrink-0 text-[var(--color-text-secondary)]"></app-icon>
              <span class="space-y-0.5">
                <span class="block text-[var(--fs-sm)] font-[var(--fw-semibold)] text-[var(--color-text-primary)]">
                  {{ choice.title }}
                </span>
                <span class="block text-[var(--fs-xs)] text-[var(--color-text-secondary)]">
                  {{ choice.description }}
                </span>
                @if (!choice.available && choice.message) {
                  <span class="flex items-start gap-1 text-[var(--fs-xs)] text-[var(--color-text-muted)]">
                    <app-icon name="info" [size]="12" class="mt-0.5 flex-shrink-0"></app-icon>
                    <span>{{ choice.message }}</span>
                  </span>
                }
              </span>
            </label>
          }
        </div>
      </div>

      <div slot="footer">
        <div class="flex items-center justify-end gap-3">
          <app-button variant="outline" (clicked)="onClose()">Volver</app-button>
          <app-button
            variant="primary"
            [disabled]="!canSubmit()"
            [loading]="loading()"
            (clicked)="onSubmit()"
            data-testid="replacement-destination-submit"
          >
            <app-icon slot="icon" name="circle-check" [size]="14"></app-icon>
            Crear reposición
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class ReplacementDestinationModalComponent {
  readonly isOpen = input<boolean>(false);
  readonly isOpenChange = output<boolean>();
  readonly replacement = input.required<ReturnReplacementView>();
  readonly loading = input<boolean>(false);
  readonly confirmed = output<ReplacementDestination>();

  readonly selected = signal<ReplacementDestination | null>(null);

  readonly choices = computed<DestinationChoice[]>(() => {
    const rr = this.replacement();
    const d = rr.destinations;
    const orderNumber = rr.original_order?.order_number;
    const paidNewOrder = d?.new_order && !d.new_order.free_of_charge;
    return [
      {
        value: 'original_order',
        icon: 'link',
        title: 'Anexar a la orden original (recomendado)',
        description: orderNumber
          ? `Remisión a $0 que aparece en la orden ${orderNumber}. No cobra de nuevo, no genera factura y no cambia los totales, pagos ni estado de la orden.`
          : 'Remisión a $0 que aparece en la orden original. No cobra de nuevo ni genera factura.',
        available: !!d?.original_order?.available,
        message: d?.original_order?.message ?? null,
      },
      {
        value: 'new_order',
        icon: 'shopping-cart',
        title: 'Anexar a una orden de venta nueva',
        description: paidNewOrder
          ? 'Orden nueva del mismo cliente con los productos devueltos al precio normal: se cobra como una venta normal.'
          : 'Orden nueva del mismo cliente con los productos devueltos en $0, con referencia a la devolución.',
        available: !!d?.new_order?.available,
        message: d?.new_order?.message ?? null,
      },
      {
        value: 'standalone',
        icon: 'package',
        title: 'Enviar como remisión suelta',
        description: 'Remisión a $0 ligada solo a la devolución, sin orden.',
        available: !!d?.standalone?.available,
        message: d?.standalone?.message ?? null,
      },
    ];
  });

  readonly canSubmit = computed(() => {
    const value = this.selected();
    return !!value && !!this.choices().find((c) => c.value === value)?.available && !this.loading();
  });

  constructor() {
    // Each time it opens: default to the first available option (option 1 when possible).
    effect(() => {
      if (!this.isOpen()) return;
      const first = this.choices().find((c) => c.available);
      this.selected.set(first?.value ?? null);
    });
  }

  onSubmit(): void {
    const value = this.selected();
    if (value && this.canSubmit()) this.confirmed.emit(value);
  }

  onClose(): void {
    this.isOpenChange.emit(false);
  }
}
