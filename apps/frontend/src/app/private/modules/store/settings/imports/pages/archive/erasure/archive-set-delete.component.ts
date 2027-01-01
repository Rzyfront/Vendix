import { ChangeDetectionStrategy, Component, DestroyRef, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../../../shared/components/input/input.component';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import type { ImportArchiveSet } from '../../../services/archive.api';
import { archiveErrorText } from '../archive-error';
import { ImportArchiveErasureApi } from './archive-erasure.api';
import { IMPORT_ERASURE_COPY } from './archive-erasure.copy';

/** «Eliminar estos datos» (ODD §18.2, u6-14). It opens in place: it already lives inside a dialog. */
@Component({
  selector: 'app-import-archive-set-delete',
  standalone: true,
  imports: [ButtonComponent, FormsModule, IconComponent, InputComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (!asking()) {
      <app-button variant="ghost" size="sm" [ariaLabel]="copy.setActionOf(set().name)" (clicked)="ask()">
        <app-icon slot="icon" name="trash-2" [size]="14" />
        {{ copy.setAction }}
      </app-button>
    } @else {
      <form
        class="flex flex-col gap-3 rounded-xl border border-error/25 bg-error/5 p-3"
        role="group"
        [attr.aria-label]="copy.setTitle"
        data-testid="delete-set"
        (ngSubmit)="remove()"
      >
        <div class="text-sm text-text-primary">
          <p class="font-medium">{{ copy.setTitle }}</p>
          <p>{{ copy.setText(set().row_count) }}</p>
        </div>
        @if (set().original.available) {
          <label class="flex min-h-11 items-start gap-2 text-sm text-text-primary">
            <input
              type="checkbox"
              name="original"
              class="mt-0.5 h-5 w-5 shrink-0 accent-primary"
              [ngModel]="withOriginal()"
              (ngModelChange)="withOriginal.set($event)"
            />
            <span>
              {{ copy.setOriginal }}
              <span class="block text-xs text-text-secondary">{{ copy.setOriginalHelp }}</span>
            </span>
          </label>
        }
        <app-input
          size="sm"
          name="typed"
          [label]="copy.typeWord"
          [error]="mismatch() ? copy.mismatch : undefined"
          [ngModel]="typed()"
          (ngModelChange)="onTyped($event)"
        />
        @if (problem()) {
          <p class="text-sm text-text-primary" role="alert">{{ problem() }}</p>
        }
        <div class="flex flex-wrap justify-end gap-2">
          <app-button variant="outline" size="sm" [disabled]="deleting()" (clicked)="asking.set(false)">{{ copy.back }}</app-button>
          <app-button type="submit" variant="outline-danger" size="sm" [loading]="deleting()">{{ copy.setConfirm }}</app-button>
        </div>
      </form>
    }
  `,
})
export class ImportArchiveSetDeleteComponent {
  private readonly api = inject(ImportArchiveErasureApi);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly set = input.required<ImportArchiveSet>();
  readonly removed = output<void>();

  readonly copy = IMPORT_ERASURE_COPY;
  readonly asking = signal(false);
  readonly withOriginal = signal(false);
  readonly typed = signal('');
  readonly mismatch = signal(false);
  readonly deleting = signal(false);
  readonly problem = signal('');

  ask(): void {
    this.typed.set('');
    this.mismatch.set(false);
    this.withOriginal.set(false);
    this.problem.set('');
    this.asking.set(true);
  }

  onTyped(value: string): void {
    this.typed.set(value);
    this.mismatch.set(false);
  }

  remove(): void {
    if (this.deleting()) return;
    const typed = this.typed().trim().toUpperCase();
    if (typed !== this.copy.word) {
      this.mismatch.set(true);
      return;
    }
    this.deleting.set(true);
    this.problem.set('');
    this.api
      .removeSet(this.set().id, typed, this.withOriginal())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success(this.copy.setDone);
          this.removed.emit();
        },
        error: async (error: unknown) => {
          this.problem.set(await archiveErrorText(error, this.copy.setError));
          this.deleting.set(false);
        },
      });
  }
}
