import { Component, computed, input } from '@angular/core';

import { IconComponent } from '../icon/icon.component';

export interface SupportDocumentGuideStep {
  title: string;
  /** Lo que falta en este paso; vacío = completo. */
  missing: string[];
}

/** «Falta: el proveedor, la fecha.» o vacío si no falta nada. */
export function missingSummary(steps: readonly SupportDocumentGuideStep[]): string {
  const missing = steps.flatMap((step) => step.missing);
  return missing.length ? `Falta: ${missing.join(', ')}.` : '';
}

/**
 * QUI-1548 — pasos del documento soporte con lo que falta en cada uno. Se
 * actualiza mientras la persona llena el formulario.
 */
@Component({
  selector: 'app-support-document-guide',
  standalone: true,
  imports: [IconComponent],
  host: { class: 'block' },
  template: `
    <ol
      class="grid grid-cols-1 gap-2 sm:grid-cols-3"
      aria-label="Pasos del documento soporte"
      data-testid="support-document-guide"
    >
      @for (step of steps(); track step.title; let i = $index) {
        <li
          class="flex items-start gap-2 rounded-lg border p-2.5"
          [class]="
            step.missing.length === 0
              ? 'border-success/30 bg-success-light'
              : i === current()
                ? 'border-primary bg-surface'
                : 'border-border bg-surface'
          "
          [attr.aria-current]="i === current() ? 'step' : null"
        >
          <span
            class="inline-flex h-5 w-5 shrink-0 items-center justify-center text-xs font-semibold"
            [class.text-success]="step.missing.length === 0"
            [class.text-text-secondary]="step.missing.length > 0"
          >
            @if (step.missing.length === 0) {
              <app-icon name="check-circle" [size]="16" />
            } @else {
              {{ i + 1 }}
            }
          </span>
          <div class="min-w-0 text-xs">
            <p class="text-sm font-medium text-text-primary">{{ step.title }}</p>
            <p class="break-words text-text-secondary">
              {{ step.missing.length ? 'Falta: ' + step.missing.join(', ') : 'Listo' }}
            </p>
          </div>
        </li>
      }
    </ol>
  `,
})
export class SupportDocumentGuideComponent {
  readonly steps = input.required<SupportDocumentGuideStep[]>();
  /** El primer paso al que le falta algo. */
  readonly current = computed(() =>
    this.steps().findIndex((step) => step.missing.length > 0),
  );
}
