import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputsearchComponent } from '../../../../../../shared/components/inputsearch/inputsearch.component';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import type { PrintFormatType } from '../../../../../../core/models/print-formats.model';
import type { TemplatesChannel } from '../../../../../../shared/constants/templates-module.constant';
import { matchesSearch } from './templates-ui';
import {
  TemplateVariableTargetRegistry,
  templateVariableInsertion,
} from './template-variable-target';
import {
  TEMPLATE_VARIABLE_CONTEXT_NOTE,
  type TemplateVariable,
  type TemplateVariableCatalog,
  type TemplateVariableGroup,
  type TemplateVariableIssue,
  type TemplateVariableScope,
  type TemplateVariableSelection,
} from './template-variables.model';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { TemplateVariablesService } from './template-variables.service';

/**
 * QUI-1199 (S7) · Side panel shared by the three editors: search, collapsible
 * groups, label, description and example of each variable, and the list of
 * invalid variables the backend validator found.
 *
 * A click inserts the variable at the cursor of the last field the person
 * wrote in (`TemplateVariableTargetRegistry` of the editor page) and always
 * emits `selected`, so editors without free text (WhatsApp bindings, print
 * blocks) decide what to do with it.
 */
@Component({
  selector: 'app-template-variables-panel',
  standalone: true,
  imports: [EmptyStateComponent, IconComponent, InputsearchComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="flex h-full min-h-0 flex-col gap-3" aria-labelledby="template-variables-title" data-testid="template-variables-panel">
      <header class="flex flex-col gap-1">
        <h2 id="template-variables-title" class="text-sm font-semibold text-text-primary">Variables</h2>
        <p class="text-xs text-text-secondary">
          Haz clic en el texto donde la quieres y luego en la variable. Al {{ sendVerb() }} se reemplaza por el dato real.
        </p>
      </header>

      @if (blockingIssues().length) {
        <div class="rounded-xl border border-error/25 bg-error/5 p-3" role="alert" data-testid="template-variables-issues">
          <p class="flex items-center gap-1.5 text-sm font-medium text-error">
            <app-icon name="alert-triangle" [size]="15" />
            {{ issuesTitle() }}
          </p>
          <ul class="mt-2 flex flex-col gap-1">
            @for (issue of blockingIssues(); track issue.field + ':' + issue.index) {
              <li>
                @if (issuesSelectable()) {
                  <button
                    type="button"
                    class="w-full rounded-xl px-2 py-1 text-left text-xs text-text-primary hover:bg-error/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-error"
                    [attr.data-testid]="'template-variable-issue-' + issue.key"
                    (click)="issueSelected.emit(issue)"
                  >
                    {{ issue.message }}
                    <span class="block text-xs text-text-secondary">{{ issuePlace(issue) }}
                    @if (issueToken(issue); as token) {
                      <code class="select-all rounded bg-surface px-1 font-mono" data-testid="template-variable-issue-token">{{ token }}</code>
                    }</span>
                  </button>
                } @else {
                  <p class="px-2 py-1 text-xs text-text-primary" [attr.data-testid]="'template-variable-issue-' + issue.key">
                    {{ issue.message }}
                    <span class="block text-xs text-text-secondary">{{ issuePlace(issue) }}
                    @if (issueToken(issue); as token) {
                      <code class="select-all rounded bg-surface px-1 font-mono" data-testid="template-variable-issue-token">{{ token }}</code>
                    }</span>
                  </p>
                }
              </li>
            }
          </ul>
          @if (hiddenIssueCount() && !legacyIssues().length) {
            <p class="mt-2 px-2 text-xs text-text-secondary" data-testid="template-variables-hidden">{{ hiddenNote() }}</p>
          }
        </div>
      }

      @if (legacyIssues().length) {
        <div class="rounded-xl border border-warning/30 bg-warning/10 p-3" role="status" data-testid="template-variables-legacy">
          <p class="flex items-center gap-1.5 text-sm font-medium text-text-primary">
            <app-icon name="alert-triangle" [size]="15" class="text-warning" />
            {{ legacyTitle() }}
          </p>
          <p class="mt-1 text-xs text-text-secondary">Variable heredada: corrígela cuando puedas. No impide guardar.</p>
          <ul class="mt-2 flex flex-col gap-1">
            @for (issue of legacyIssues(); track issue.field + ':' + issue.index) {
              <li>
                @if (issuesSelectable()) {
                  <button
                    type="button"
                    class="w-full rounded-xl px-2 py-1 text-left text-xs text-text-primary hover:bg-warning/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-warning"
                    [attr.data-testid]="'template-variable-legacy-' + issue.key"
                    (click)="issueSelected.emit(issue)"
                  >
                    {{ issue.message }}
                    <span class="block text-xs text-text-secondary">{{ issuePlace(issue) }}
                    @if (issueToken(issue); as token) {
                      <code class="select-all rounded bg-surface px-1 font-mono" data-testid="template-variable-issue-token">{{ token }}</code>
                    }</span>
                  </button>
                } @else {
                  <p class="px-2 py-1 text-xs text-text-primary" [attr.data-testid]="'template-variable-legacy-' + issue.key">
                    {{ issue.message }}
                    <span class="block text-xs text-text-secondary">{{ issuePlace(issue) }}
                    @if (issueToken(issue); as token) {
                      <code class="select-all rounded bg-surface px-1 font-mono" data-testid="template-variable-issue-token">{{ token }}</code>
                    }</span>
                  </p>
                }
              </li>
            }
          </ul>
          @if (hiddenIssueCount()) {
            <p class="mt-2 px-2 text-xs text-text-secondary" data-testid="template-variables-hidden">{{ hiddenNote() }}</p>
          }
        </div>
      }

      <app-inputsearch
        size="sm"
        placeholder="Buscar variable"
        ariaLabel="Buscar variable"
        [debounceTime]="150"
        (searchChange)="search.set($event)"
      />

      @if (hint()) {
        <p class="flex items-start gap-1.5 rounded-xl bg-warning/10 px-2 py-1.5 text-xs text-text-primary" role="status" data-testid="template-variables-hint">
          <app-icon name="info" [size]="14" class="mt-0.5 shrink-0 text-warning" />
          {{ hint() }}
        </p>
      }

      <div class="min-h-0 flex-1 overflow-y-auto pr-1">
        @if (loading()) {
          <div class="flex flex-col gap-2" role="status" aria-label="Cargando variables">
            @for (row of skeletonRows; track row) {
              <div class="h-10 animate-pulse rounded-xl bg-surface-secondary"></div>
            }
          </div>
        } @else if (error()) {
          <app-empty-state
            size="sm"
            mode="error"
            icon="alert-triangle"
            title="No pudimos cargar las variables"
            [description]="error()"
            [showActionButton]="false"
            (retry)="load()"
          />
        } @else if (!filteredGroups().length) {
          <app-empty-state
            size="sm"
            [mode]="search() ? 'filtered' : 'empty'"
            icon="search-x"
            [title]="search() ? 'Ninguna variable coincide' : 'Este formato no tiene variables'"
            [description]="search() ? 'Prueba con otra palabra, por ejemplo «cliente» o «total».' : null"
            [showActionButton]="false"
          />
        } @else {
          <div class="flex flex-col gap-2">
            @for (group of filteredGroups(); track group.key) {
              <div class="rounded-xl border border-border">
                <button
                  type="button"
                  class="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm font-medium text-text-primary hover:bg-surface-secondary"
                  [attr.aria-expanded]="isOpen(group.key)"
                  [attr.aria-controls]="'template-variables-group-' + group.key"
                  [attr.data-testid]="'template-variables-group-' + group.key"
                  (click)="toggle(group.key)"
                >
                  <span>{{ group.label }}</span>
                  <span class="flex items-center gap-1.5 text-xs font-normal text-text-secondary">
                    {{ group.variables.length }}
                    <app-icon [name]="isOpen(group.key) ? 'chevron-down' : 'chevron-right'" [size]="14" />
                  </span>
                </button>
                @if (isOpen(group.key)) {
                  <ul [id]="'template-variables-group-' + group.key" class="flex flex-col border-t border-border p-1">
                    @for (variable of group.variables; track variable.key) {
                      <li>
                        <button
                          type="button"
                          class="flex w-full flex-col gap-0.5 rounded-xl px-2 py-1.5 text-left hover:bg-primary/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                          [title]="'Insertar ' + variable.label"
                          [attr.data-testid]="'template-variable-' + variable.key"
                          (click)="pick(variable)"
                        >
                          <span class="flex items-center justify-between gap-2">
                            <span class="text-sm text-text-primary">{{ variable.label }}</span>
                            <code class="truncate rounded-md bg-surface-secondary px-1.5 py-0.5 text-xs text-text-secondary">{{ tokenOf(variable) }}</code>
                          </span>
                          @if (variable.description) {
                            <span class="text-xs text-text-secondary">{{ variable.description }}</span>
                          }
                          @if (variable.sample) {
                            <span class="text-xs text-text-secondary">Ejemplo: {{ variable.sample }}</span>
                          }
                          @if (contextNote(variable); as note) {
                            <span class="flex items-start gap-1 text-xs text-text-primary">
                              <app-icon name="alert-triangle" [size]="12" class="mt-0.5 shrink-0 text-warning" />
                              {{ note }}
                            </span>
                          }
                        </button>
                      </li>
                    }
                  </ul>
                }
              </div>
            }
          </div>
        }
      </div>
    </section>
  `,
})
export class TemplateVariablesPanelComponent {
  private readonly variables = inject(TemplateVariablesService);
  private readonly registry = inject(TemplateVariableTargetRegistry, { optional: true });
  private readonly toast = inject(ToastService);

  readonly channel = input.required<TemplatesChannel>();
  /** Print: the catalog of this format. */
  readonly formatType = input<PrintFormatType | null>(null);
  /** Email/WhatsApp: narrow to one use; null shows every group (D37). */
  readonly scope = input<TemplateVariableScope | null>(null);
  /** Issues reported by the validator (`injectTemplateVariableValidation`); legacy ones show as a warning. */
  readonly issues = input<TemplateVariableIssue[]>([]);
  /**
   * Issues the backend found but did not send (it sends the first 50,
   * new ones first). The ones not shown are legacy when any legacy one is shown.
   */
  readonly hiddenIssueCount = input(0);
  /**
   * True when the editor takes the person to the place of an issue
   * (`issueSelected`); otherwise the issues are plain text, not buttons that do nothing.
   */
  readonly issuesSelectable = input(false);
  /** Spanish name of each validated field (`subject` → «Asunto»); unknown fields show as sent. */
  readonly fieldLabels = input<Readonly<Record<string, string>>>({});
  /** What to say when a variable is picked with no text field to receive it (print names its fields). */
  readonly noTargetHint = input('Haz clic primero en el texto donde va la variable y vuelve a elegirla.');

  readonly selected = output<TemplateVariableSelection>();
  readonly issueSelected = output<TemplateVariableIssue>();

  protected readonly skeletonRows = [1, 2, 3, 4, 5];
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly catalog = signal<TemplateVariableCatalog | null>(null);
  protected readonly search = signal('');
  protected readonly hint = signal('');
  /** Groups the person collapsed or expanded; the first one starts open. */
  private readonly toggled = signal<ReadonlySet<string>>(new Set());

  protected readonly sendVerb = computed(() => (this.channel() === 'print' ? 'imprimir' : 'enviar'));

  protected readonly filteredGroups = computed<TemplateVariableGroup[]>(() => {
    const term = this.search();
    return (this.catalog()?.groups ?? [])
      .map((group) => ({
        ...group,
        variables: group.variables.filter((variable) =>
          matchesSearch(term, variable.label, variable.key, variable.description, group.label),
        ),
      }))
      .filter((group) => group.variables.length > 0);
  });

  /** Issues new in this edit (they block saving). */
  protected readonly blockingIssues = computed(() => this.issues().filter((issue) => !issue.legacy));
  /** Invalid variables the saved content already had: warning only. */
  protected readonly legacyIssues = computed(() => this.issues().filter((issue) => issue.legacy));

  /** The hidden issues may be new ones only when no legacy one made it into the list. */
  private readonly hiddenMayBlock = computed(() => this.hiddenIssueCount() > 0 && !this.legacyIssues().length);

  protected readonly issuesTitle = computed(() => {
    const count = this.blockingIssues().length;
    if (this.hiddenMayBlock()) return `Hay al menos ${count} variables que no existen`;
    return count === 1 ? 'Hay 1 variable que no existe' : `Hay ${count} variables que no existen`;
  });

  protected readonly legacyTitle = computed(() => {
    const count = this.legacyIssues().length + this.hiddenIssueCount();
    return count === 1 ? 'Hay 1 variable heredada' : `Hay ${count} variables heredadas`;
  });

  protected readonly hiddenNote = computed(() => {
    const hidden = this.hiddenIssueCount();
    return `Y ${hidden} más que no se muestran: corrige estas y aparecerán las siguientes.`;
  });

  constructor() {
    effect(() => {
      // Reload when the editor switches format or use.
      this.channel();
      this.formatType();
      this.scope();
      untracked(() => void this.load());
    });
  }

  async load(): Promise<void> {
    const query = { channel: this.channel(), formatType: this.formatType(), scope: this.scope() };
    if (query.channel === 'print' && !query.formatType) return;
    this.loading.set(true);
    this.error.set(null);
    try {
      const catalog = await firstValueFrom(this.variables.catalog(query));
      if (this.isCurrent(query)) {
        this.catalog.set(catalog);
        this.toggled.set(new Set());
      }
    } catch (error) {
      if (this.isCurrent(query)) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (this.isCurrent(query)) this.loading.set(false);
    }
  }

  protected isOpen(groupKey: string): boolean {
    // While searching every match is shown.
    if (this.search().trim()) return true;
    const first = this.catalog()?.groups[0]?.key === groupKey;
    return first !== this.toggled().has(groupKey);
  }

  protected toggle(groupKey: string): void {
    const next = new Set(this.toggled());
    if (next.has(groupKey)) next.delete(groupKey);
    else next.add(groupKey);
    this.toggled.set(next);
  }

  protected tokenOf(variable: TemplateVariable): string {
    return templateVariableInsertion(this.channel(), variable).text;
  }

  protected contextNote(variable: TemplateVariable): string {
    return variable.requires_context ? TEMPLATE_VARIABLE_CONTEXT_NOTE[variable.requires_context] : '';
  }

  protected issuePlace(issue: TemplateVariableIssue): string {
    const field = this.fieldLabels()[issue.field] ?? issue.field;
    // WhatsApp binds data to numbered parameters: there is no text position.
    if (this.channel() === 'whatsapp') return field;
    // The email body is checked as compiled HTML: its line and column mean nothing to the person.
    if (this.issueToken(issue)) return field;
    return `${field} · línea ${issue.line}, columna ${issue.column}`;
  }

  /** The variable as typed, selectable so it can be found in the design; only where there is no usable position. */
  protected issueToken(issue: TemplateVariableIssue): string {
    return this.channel() === 'email' && issue.field === 'body_html' ? `{{${issue.key}}}` : '';
  }

  /** Below `lg` the side panel takes the whole width (the editor's mobile layout). */
  private coversEditor(): boolean {
    return typeof window !== 'undefined' && window.matchMedia?.('(max-width: 1023px)').matches === true;
  }

  protected pick(variable: TemplateVariable): void {
    const insertion = templateVariableInsertion(this.channel(), variable);
    if (this.registry) {
      const inserted = this.registry.insert(insertion);
      this.hint.set(inserted ? '' : this.noTargetHint());
      // On a phone the panel covers the field: without this the person sees
      // nothing happen, taps again and the variable ends up twice.
      if (inserted && this.coversEditor()) {
        this.toast.success(`Variable insertada en ${this.registry.activeLabel()}`, undefined, 2000);
      }
    }
    this.selected.emit({ variable, token: insertion.text });
  }

  private isCurrent(query: { channel: TemplatesChannel; formatType: PrintFormatType | null; scope: TemplateVariableScope | null }): boolean {
    return (
      this.channel() === query.channel &&
      this.formatType() === query.formatType &&
      this.scope() === query.scope
    );
  }
}
