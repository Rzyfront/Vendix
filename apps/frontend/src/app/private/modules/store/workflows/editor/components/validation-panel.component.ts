import { Component, computed, inject, input, output } from '@angular/core';
import { ButtonComponent, IconComponent } from '../../../../../../shared/components/index';
import { WorkflowIssueView } from '../../interfaces/workflow.interfaces';
import { GENERAL_BUCKET, WorkflowEditorStore } from '../workflow-editor.store';
import { issueStageKey, issueTriggerIndex } from '../workflow-editor.utils';
import { triggerLabel } from '../../../../../../shared/workflows/contract/workflow-triggers';

interface Group {
  id: string;
  title: string;
  issues: WorkflowIssueView[];
}

/** Backend validation result grouped by stage; clicking an item selects stage and tab. */
@Component({
  selector: 'app-validation-panel',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  template: `
    <section class="flex flex-col gap-2 rounded-xl border p-3" [class]="errors().length === 0 ? 'border-success/25 bg-success/10' : 'border-error/25 bg-error/10'" aria-label="Resultado de la validación" role="status">
      <div class="flex items-center justify-between gap-2">
        <h2 class="flex items-center gap-2 text-sm font-bold text-text-primary">
          <app-icon [name]="errors().length === 0 ? 'check-circle' : 'alert-circle'" [size]="16" />
          @if (errors().length === 0) {
            El flujo es válido{{ warnings().length > 0 ? ', con avisos por revisar' : '' }}
          } @else {
            {{ errors().length }} {{ errors().length === 1 ? 'problema por corregir' : 'problemas por corregir' }}
          }
        </h2>
        <app-button variant="ghost" size="xsm" ariaLabel="Cerrar resultado" (clicked)="closed.emit()">
          <app-icon name="x" [size]="12" slot="icon" />
        </app-button>
      </div>
      @for (group of groups(); track group.id) {
        <div>
          <p class="text-xs font-semibold text-text-primary">{{ group.title }}</p>
          <ul class="list-disc pl-5">
            @for (issue of group.issues; track $index) {
              <li class="text-xs text-text-primary">
                @if (linked(issue)) {
                  <button type="button" class="text-left underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20" (click)="store.goToIssue(issue)">{{ issue.message }}</button>
                } @else {
                  {{ issue.message }}
                }
              </li>
            }
          </ul>
        </div>
      }
      @if (warnings().length > 0) {
        <div>
          <p class="text-xs font-semibold text-text-primary">Avisos</p>
          <ul class="list-disc pl-5">
            @for (w of warnings(); track $index) {
              <li class="text-xs text-text-secondary">
                @if (linked(w)) {
                  <button type="button" class="text-left underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20" (click)="store.goToIssue(w)">{{ w.message }}</button>
                } @else {
                  {{ w.message }}
                }
              </li>
            }
          </ul>
        </div>
      }
    </section>
  `,
})
export class ValidationPanelComponent {
  protected readonly store = inject(WorkflowEditorStore);
  readonly errors = input<WorkflowIssueView[]>([]);
  readonly warnings = input<WorkflowIssueView[]>([]);
  readonly closed = output<void>();

  /** The message opens the step or the trigger it is about. */
  linked(issue: WorkflowIssueView): boolean {
    return issueStageKey(issue, this.store.draft()) !== null || issueTriggerIndex(issue) !== null;
  }

  readonly groups = computed<Group[]>(() => {
    const draft = this.store.draft();
    const map = new Map<string, Group>();
    for (const issue of this.errors()) {
      const key = issueStageKey(issue, draft);
      const index = key ? null : issueTriggerIndex(issue);
      const trigger = index === null ? undefined : draft?.triggers?.[index];
      const id = key ?? (trigger ? `trigger:${index}` : GENERAL_BUCKET);
      const title = key
        ? (draft?.stages.find((s) => s.key === key)?.name ?? key)
        : trigger
          ? `Disparador: ${triggerLabel(trigger)}`
          : 'Flujo en general';
      const group = map.get(id) ?? { id, title, issues: [] };
      group.issues.push(issue);
      map.set(id, group);
    }
    return [...map.values()];
  });
}
