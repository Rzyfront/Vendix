import { ChangeDetectionStrategy, Component, effect, inject, model, output, signal, untracked } from '@angular/core';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { LEARNING_LIMITS, type LearningIssue } from '../../../../../shared/learning-routes/learning-routes.contract';
import { LearningRouteEditorStore } from '../state/learning-route-editor.store';
import { FIELD_CLASS, LABEL_CLASS, valueOf } from './learning-field';

/** Antes de publicar: qué falta, qué voces quedarían por fuera y una nota para el historial. */
@Component({
  selector: 'app-learning-publish-dialog',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [isOpen]="isOpen()" (isOpenChange)="isOpen.set($event)" [title]="store.head()?.status === 'published' ? 'Publicar los cambios' : 'Publicar la ruta'" size="md">
      <div class="flex flex-col gap-4">
        @if (store.issues().length) {
          <div class="rounded-xl border border-warning/25 bg-warning/10 p-3" role="alert" data-testid="publish-issues">
            <p class="text-sm font-semibold text-text-primary">Completa esto para poder publicar</p>
            <ul class="mt-2 flex flex-col gap-1">
              @for (issue of store.issues(); track $index) {
                <li>
                  <button type="button" class="flex w-full items-start gap-2 rounded-md px-1 py-1 text-left text-sm text-text-primary hover:bg-warning/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary" (click)="open(issue)">
                    <app-icon name="chevron-right" [size]="14" class="mt-0.5 shrink-0" />
                    {{ issue.message }}
                  </button>
                </li>
              }
            </ul>
          </div>
        } @else {
          <p class="text-sm text-text-primary">
            Las tiendas verán {{ store.slides().length === 1 ? 'la diapositiva' : 'las ' + store.slides().length + ' diapositivas' }} en Ayuda › Rutas de aprendizaje. Lo que edites después no se ve hasta que vuelvas a publicar.
          </p>
          @if (store.outdatedSlides().length; as count) {
            <p class="flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/10 p-3 text-sm text-text-primary" role="status" data-testid="publish-outdated">
              <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" />
              {{ count === 1 ? 'Una diapositiva tiene una voz desactualizada y saldrá sin voz.' : count + ' diapositivas tienen la voz desactualizada y saldrán sin voz.' }}
            </p>
          }
          <label class="block">
            <span [class]="label">Nota para el historial (opcional)</span>
            <input type="text" [class]="field" placeholder="Ej.: Se agregó el repaso" [maxlength]="maxNote" [value]="note()" (input)="note.set(value($event))" />
          </label>
        }
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button variant="primary" data-testid="publish-confirm" [loading]="store.busy()" [disabled]="!!store.issues().length || store.busy()" (clicked)="publish.emit(note().trim())">
          Publicar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class LearningPublishDialogComponent {
  protected readonly store = inject(LearningRouteEditorStore);
  readonly isOpen = model(false);
  readonly publish = output<string>();
  /** La persona tocó un pendiente: el editor la lleva a ese lugar. */
  readonly issueOpened = output<LearningIssue>();

  protected readonly label = LABEL_CLASS;
  protected readonly field = FIELD_CLASS;
  protected readonly maxNote = LEARNING_LIMITS.note;
  protected readonly value = valueOf;
  protected readonly note = signal('');

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => this.note.set(''));
    });
  }

  protected open(issue: LearningIssue): void {
    this.isOpen.set(false);
    this.issueOpened.emit(issue);
  }
}
