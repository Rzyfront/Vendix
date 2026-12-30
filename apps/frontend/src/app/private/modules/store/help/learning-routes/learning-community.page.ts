import { Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { map } from 'rxjs';
import { StickyHeaderComponent } from '../../../../../shared/components/sticky-header/sticky-header.component';
import { LearningCommunityPanelComponent } from '../../../../../shared/learning-routes/community/learning-community-panel.component';

/**
 * Comentarios y preguntas de una ruta, en su propia página. Aquí abre el aviso
 * «Respondimos tu pregunta» (`?pregunta=<id>`), con esa pregunta resaltada.
 */
@Component({
  selector: 'app-learning-community-page',
  standalone: true,
  imports: [StickyHeaderComponent, LearningCommunityPanelComponent],
  template: `
    <app-sticky-header
      title="Comentarios y preguntas"
      subtitle="Ruta de aprendizaje"
      icon="message-circle"
      [showBackButton]="true"
      backRoute="/admin/help/learning-routes"
    ></app-sticky-header>
    <div class="mx-auto w-full max-w-2xl p-3 md:p-6">
      @if (routeId(); as id) {
        <app-learning-community-panel
          [routeId]="id"
          [focusQuestion]="question()"
        ></app-learning-community-panel>
      } @else {
        <p class="py-10 text-center text-sm text-text-secondary">Esta ruta no existe.</p>
      }
    </div>
  `,
})
export class LearningCommunityPage {
  private readonly route = inject(ActivatedRoute);
  private readonly params = toSignal(this.route.paramMap, {
    initialValue: this.route.snapshot.paramMap,
  });

  protected readonly routeId = computed(() => {
    const id = Number(this.params().get('id'));
    return Number.isInteger(id) && id > 0 ? id : null;
  });
  protected readonly question = toSignal(
    this.route.queryParamMap.pipe(map((params) => params.get('pregunta'))),
    { initialValue: this.route.snapshot.queryParamMap.get('pregunta') },
  );
}
