import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  untracked,
} from '@angular/core';

import { AttendanceSessionService } from '../services/attendance-session.service';
import { AttendanceMarkModalComponent } from './attendance-mark-modal.component';

/** QUI-1375 · Existe solo con la función activa: al montarse empieza, al irse se apaga. */
@Component({
  selector: 'app-attendance-host',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AttendanceMarkModalComponent],
  template: `
    @if (session.isOpen()) {
      <app-attendance-mark-modal />
    }
  `,
})
export class AttendanceHostComponent {
  protected readonly session = inject(AttendanceSessionService);
  readonly storeId = input.required<number>();

  constructor() {
    effect(() => {
      this.storeId();
      untracked(() => this.session.start());
    });
    inject(DestroyRef).onDestroy(() => this.session.stop());
  }
}
