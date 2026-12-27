import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
} from '@angular/core';

import type { ImportRunStatus } from '../../../../../../../../shared/constants/imports-contract';
import { ImportRunStore } from '../../../state/import-run.store';
import { ApplyLoadingComponent } from './apply-loading.component';
import { ApplyResultComponent } from './apply-result.component';

const RESULT_STATUSES: readonly ImportRunStatus[] = ['completed', 'partial', 'reverted', 'partially_reverted'];

/** «Cargando» or «Listo» of the import on screen (ODD §14.3, §14.4). */
@Component({
  selector: 'app-import-apply-step',
  standalone: true,
  imports: [ApplyLoadingComponent, ApplyResultComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (finished()) {
      <app-import-apply-result />
    } @else {
      <app-import-apply-loading />
    }
  `,
})
export class ApplyStepComponent {
  private readonly store = inject(ImportRunStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly finished = computed(() => {
    const status = this.store.view()?.status;
    return !!status && RESULT_STATUSES.includes(status);
  });

  constructor() {
    // The shell only moves the focus between steps; both screens of this one are the same step (P7).
    let previous: boolean | null = null;
    effect(() => {
      const finished = this.finished();
      if (previous !== null && previous !== finished) {
        afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>('h1')?.focus(), {
          injector: this.injector,
        });
      }
      previous = finished;
    });
  }
}
