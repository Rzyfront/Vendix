import { ChangeDetectionStrategy, Component, computed, effect, input, model, output, signal, untracked } from '@angular/core';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { LEARNING_LIMITS } from '../../../../../shared/learning-routes/learning-routes.contract';
import { ROUTE_STARTERS } from '../state/learning-route-starters';
import { FIELD_CLASS, LABEL_CLASS, valueOf } from './learning-field';

/** Galería de puntos de partida: para crear una ruta (pide el nombre) o empezar otra vez. */
@Component({
  selector: 'app-learning-route-gallery',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="creating() ? 'Nueva ruta' : 'Cambiar el punto de partida'"
      [subtitle]="creating() ? 'Nace como borrador: las tiendas no la ven hasta que la publiques' : 'Reemplaza las diapositivas de ahora. Puedes volver con Deshacer'"
      size="lg"
      [fullScreenOnMobile]="true"
    >
      <div class="flex flex-col gap-4">
        @if (creating()) {
          <label class="block">
            <span [class]="label">Nombre de la ruta</span>
            <input type="text" [class]="field" data-testid="gallery-title" placeholder="Ej.: Meseros con Vendix" [maxLength]="maxTitle" [value]="title()" (input)="title.set(value($event))" />
          </label>
        }
        <div>
          <h3 [class]="label">Elige un punto de partida</h3>
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2" role="group" aria-label="Puntos de partida">
            @for (item of starters; track item.id) {
              <button
                type="button"
                class="flex items-start gap-3 rounded-2xl border bg-surface p-3 text-left transition hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                [class.border-primary]="selected() === item.id"
                [class.border-border]="selected() !== item.id"
                [attr.aria-pressed]="selected() === item.id"
                [attr.data-testid]="'starter-' + item.id"
                (click)="selected.set(item.id)"
              >
                <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  <app-icon [name]="item.icon" [size]="18" />
                </span>
                <span class="min-w-0">
                  <span class="block text-sm font-semibold text-text-primary">{{ item.name }}</span>
                  <span class="block text-xs text-text-primary">{{ item.description }}</span>
                </span>
              </button>
            }
          </div>
        </div>
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button variant="primary" data-testid="gallery-confirm" [loading]="busy()" [disabled]="!ready()" (clicked)="confirm()">
          {{ creating() ? 'Crear ruta' : 'Usar este diseño' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class LearningRouteGalleryComponent {
  readonly isOpen = model(false);
  readonly creating = input(true);
  readonly busy = input(false);
  readonly chosen = output<{ title: string; starter: string }>();

  protected readonly starters = ROUTE_STARTERS;
  protected readonly label = LABEL_CLASS;
  protected readonly field = FIELD_CLASS;
  protected readonly maxTitle = LEARNING_LIMITS.title;
  protected readonly value = valueOf;
  protected readonly title = signal('');
  protected readonly selected = signal(ROUTE_STARTERS[0].id);
  protected readonly ready = computed(() => !this.busy() && (!this.creating() || !!this.title().trim()));

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => {
        this.title.set('');
        this.selected.set(ROUTE_STARTERS[0].id);
      });
    });
  }

  protected confirm(): void {
    if (this.ready()) this.chosen.emit({ title: this.title().trim(), starter: this.selected() });
  }
}
