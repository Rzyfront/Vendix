import { ChangeDetectionStrategy, Component, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { BadgeComponent } from '../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { EmptyStateComponent } from '../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { LearningRoutesAdminService } from '../../../../../shared/learning-routes/learning-routes-admin.service';
import type { LearningRouteVersion } from '../../../../../shared/learning-routes/learning-routes.contract';
import { formatTemplateDate } from '../../../store/settings/templates/shared/templates-ui';
import { durationLabel } from '../state/learning-route-doc';

/** Lo que se ha publicado, quién y cuándo. Restaurar lo trae al borrador. */
@Component({
  selector: 'app-learning-route-history',
  standalone: true,
  imports: [BadgeComponent, ButtonComponent, EmptyStateComponent, IconComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [isOpen]="isOpen()" (isOpenChange)="isOpen.set($event)" title="Historial de versiones" subtitle="Cada vez que publicas queda una versión" size="md" [fullScreenOnMobile]="true">
      <div class="flex min-h-72 flex-col gap-3" data-testid="route-history">
        @if (loading()) {
          <div class="flex flex-col gap-2" role="status" aria-label="Cargando historial">
            @for (row of [1, 2, 3]; track row) {
              <div class="h-16 animate-pulse rounded-xl bg-surface-secondary"></div>
            }
          </div>
        } @else if (error()) {
          <app-empty-state size="sm" mode="error" icon="alert-triangle" title="No pudimos cargar el historial" [description]="error()" [showActionButton]="false" (retry)="load()" />
        } @else if (!versions().length) {
          <app-empty-state size="sm" icon="history" title="Aún no hay versiones" description="La primera aparece cuando publiques la ruta." [showActionButton]="false" />
        } @else {
          <ol class="flex flex-col gap-2" aria-label="Versiones, de la más reciente a la más antigua">
            @for (version of versions(); track version.version) {
              <li class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border p-3">
                <div class="flex min-w-0 flex-1 flex-col gap-1">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-sm font-medium text-text-primary">Versión {{ version.version }}</span>
                    @if (version.is_current) {
                      <app-badge size="xs" variant="success">La ven las tiendas</app-badge>
                    }
                  </div>
                  @if (version.note) {
                    <p class="text-xs text-text-primary">{{ version.note }}</p>
                  }
                  <p class="text-xs text-text-primary">
                    {{ version.created_by ?? 'Equipo de Vendix' }} · {{ date(version.created_at) }} · {{ version.slide_count }} diapositivas · {{ duration(version.duration_seconds) }}
                  </p>
                </div>
                <app-button size="sm" variant="ghost" [ariaLabel]="'Restaurar la versión ' + version.version" [disabled]="busy()" [attr.data-testid]="'restore-' + version.version" (clicked)="ask(version)">
                  <app-icon slot="icon" name="rotate-ccw" [size]="14" />
                  Restaurar
                </app-button>
              </li>
            }
          </ol>
        }
      </div>
    </app-modal>
  `,
})
export class LearningRouteHistoryComponent {
  private readonly api = inject(LearningRoutesAdminService);
  private readonly dialog = inject(DialogService);
  readonly isOpen = model(false);
  readonly routeId = input.required<number>();
  readonly busy = input(false);
  readonly restore = output<number>();

  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly versions = signal<LearningRouteVersion[]>([]);
  protected readonly duration = durationLabel;
  protected readonly date = (value: string) => formatTemplateDate(value);

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      this.routeId();
      untracked(() => void this.load());
    });
  }

  protected async load(): Promise<void> {
    const id = this.routeId();
    this.loading.set(true);
    this.error.set('');
    try {
      const versions = await firstValueFrom(this.api.versions(id));
      if (id === this.routeId()) this.versions.set(versions);
    } catch (error) {
      if (id === this.routeId()) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (id === this.routeId()) this.loading.set(false);
    }
  }

  protected async ask(version: LearningRouteVersion): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: `Restaurar la versión ${version.version}`,
      message:
        'El borrador vuelve a como estaba en esa versión. Lo que ven las tiendas no cambia hasta que publiques. Mientras sigas en el editor puedes volver con Deshacer, pero solo vuelven los textos y el diseño: las voces quedan las de esa versión, y donde el guion sea distinto hay que generar la voz otra vez.',
      confirmText: 'Restaurar',
      cancelText: 'Cancelar',
    });
    if (confirmed) this.restore.emit(version.version);
  }
}
