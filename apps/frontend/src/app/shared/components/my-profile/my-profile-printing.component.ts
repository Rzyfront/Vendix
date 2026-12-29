import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import {
  PrintDestinationPreference,
  printDestinationPreference,
  savePrintDestinationPreference,
} from '../../services/vendix-print/print-device';
import { VendixPrintLiveService } from '../../services/vendix-print/vendix-print-live.service';
import { IconComponent } from '../icon/icon.component';
import { ToastService } from '../toast/toast.service';

const OPTIONS: readonly { value: PrintDestinationPreference; label: string; hint: string }[] = [
  {
    value: 'point',
    label: 'Enviar al punto de impresión',
    hint: 'Sale en el equipo que eligió la tienda, sin abrir ninguna ventana',
  },
  {
    value: 'here',
    label: 'Imprimir aquí',
    hint: 'Abre la ventana de impresión de este dispositivo',
  },
  { value: 'ask', label: 'Preguntar siempre', hint: 'Eliges cada vez que tocas «Imprimir»' },
];

/**
 * QUI-1494 — qué pasa al tocar «Imprimir» en este dispositivo. Se guarda aquí, no en la
 * cuenta. Las comandas que salen solas van siempre a cocina.
 */
@Component({
  selector: 'app-my-profile-printing',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [IconComponent],
  template: `
    <section
      class="rounded-2xl border border-border bg-surface p-4 shadow-sm md:p-6"
      aria-labelledby="printing-title"
    >
      <h2 id="printing-title" class="text-base font-semibold text-text-primary">Al tocar «Imprimir»</h2>
      <p class="mb-3 text-xs text-text-secondary">
        Solo en este dispositivo. Las comandas que salen solas van siempre a cocina.
      </p>
      <div class="space-y-2" role="radiogroup" aria-labelledby="printing-title">
        @for (option of options; track option.value) {
          <label
            class="flex min-h-14 cursor-pointer items-center gap-3 rounded-xl border px-3 py-2 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary"
            [class]="option.value === value() ? 'border-primary bg-primary/10' : 'border-border hover:bg-primary/5'"
          >
            <input
              type="radio"
              class="h-4 w-4 shrink-0 accent-[var(--color-primary)]"
              name="print-destination"
              [value]="option.value"
              [checked]="option.value === value()"
              [attr.data-testid]="'printing-' + option.value"
              (change)="choose(option.value)"
            />
            <span class="min-w-0">
              <span class="block text-sm font-semibold text-text-primary">{{ option.label }}</span>
              <span class="block text-xs text-text-secondary">{{ option.hint }}</span>
            </span>
          </label>
        }
      </div>
      @if (!hasPoint()) {
        <p class="mt-3 flex items-start gap-2 text-xs text-text-secondary" data-testid="printing-no-point">
          <app-icon name="info" [size]="14" class="mt-0.5 shrink-0" />
          La tienda todavía no tiene un equipo que imprima: por ahora todo se imprime aquí.
        </p>
      }
    </section>
  `,
})
export class MyProfilePrintingComponent {
  private readonly toast = inject(ToastService);
  private readonly live = inject(VendixPrintLiveService);

  protected readonly options = OPTIONS;
  protected readonly value = signal(printDestinationPreference());
  protected readonly hasPoint = computed(
    () => (this.live.summary()?.direct_formats.length ?? 0) > 0,
  );

  protected choose(value: PrintDestinationPreference): void {
    this.value.set(value);
    if (savePrintDestinationPreference(value)) this.toast.success('Guardado en este dispositivo');
    else this.toast.error('Este navegador no guarda datos: solo vale hasta que recargues.');
  }
}
