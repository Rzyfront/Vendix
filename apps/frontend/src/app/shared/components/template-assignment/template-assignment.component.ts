import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  Injector,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ToggleComponent } from '../toggle/toggle.component';
import { SelectorComponent, SelectorOption } from '../selector/selector.component';
import { IconComponent } from '../icon/icon.component';
import { ToastService } from '../toast/toast.service';
import { canOpenModuleTab } from '../module-tabs-shell/module-tab.model';
import { moduleTabAccess } from '../module-tabs-shell/module-tab-permission.guard';
import {
  TEMPLATES_LEGACY_PANEL_PATHS,
  TEMPLATES_MANAGE_PERMISSIONS,
  TEMPLATES_READ_PERMISSIONS,
} from '../../constants/templates-module.constant';
import {
  TemplateAssignmentScope,
  TemplateAssignmentService,
  TemplateAssignmentValue,
  TemplateChannel,
  TemplateOption,
} from './template-assignment.service';

interface ChannelState {
  channel: TemplateChannel;
  toggleLabel: string;
  selectorLabel: string;
  manageRoute: string;
  options: TemplateOption[];
  template_id: number | null;
  enabled: boolean;
  saving: boolean;
}

/**
 * QUI-1131 · Template + «Enviar este correo» switch of a business flow
 * (product, order event, campaign, workflow node). One row per channel;
 * the switch is off by default and nothing is sent while it is off.
 *
 * - With `scopeRef` the choice is saved at once.
 * - Without it (e.g. a product not created yet) the choice stays local:
 *   the host calls `saveFor(newId)` after creating the record.
 */
@Component({
  selector: 'app-template-assignment',
  standalone: true,
  imports: [ToggleComponent, SelectorComponent, IconComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-4" data-testid="template-assignment">
      @if (label()) {
        <div class="flex flex-col gap-0.5">
          <span class="text-sm font-semibold text-text-primary">{{ label() }}</span>
          @if (description()) {
            <span class="text-xs text-text-secondary">{{ description() }}</span>
          }
        </div>
      }
      @for (row of rows(); track row.channel) {
        <div class="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3">
          <div class="flex items-center justify-between gap-3">
            <span class="text-sm text-text-primary">{{ row.toggleLabel }}</span>
            <app-toggle
              [checked]="row.enabled"
              [disabled]="disabled() || row.saving || (!row.template_id && !row.enabled)"
              [ariaLabel]="row.toggleLabel"
              (changed)="onToggle(row.channel, $event)"
            />
          </div>
          @if (row.options.length) {
            <app-selector
              [label]="row.selectorLabel"
              placeholder="Elige una plantilla"
              [options]="optionsFor(row)"
              [value]="row.template_id"
              [disabled]="disabled() || row.saving"
              [searchable]="row.options.length > 8"
              (valueChange)="onTemplate(row.channel, $event)"
            />
          } @else if (!loading()) {
            <p class="flex items-center gap-2 text-xs text-text-secondary">
              <app-icon name="info" [size]="14" />
              Aún no tienes plantillas.
              @if (canManageTab(row.channel)) {
                <a
                  class="inline-flex items-center gap-1 font-medium text-primary underline"
                  [routerLink]="[row.manageRoute, 'new']"
                  target="_blank"
                  rel="noopener"
                  data-testid="template-assignment-create"
                >
                  Crear una plantilla
                  <app-icon name="external-link" [size]="12" />
                </a>
              }
            </p>
          }
          @if (row.template_id && canOpenTab(row.channel)) {
            <a
              class="inline-flex w-fit items-center gap-1 text-xs font-medium text-primary underline underline-offset-2"
              [routerLink]="[row.manageRoute, row.template_id]"
              target="_blank"
              rel="noopener"
              [attr.aria-label]="(canManageTab(row.channel) ? 'Editar' : 'Ver') + ' plantilla (se abre en una pestaña nueva)'"
              data-testid="template-assignment-edit"
            >
              <app-icon [name]="canManageTab(row.channel) ? 'pencil' : 'eye'" [size]="12" />
              {{ canManageTab(row.channel) ? 'Editar plantilla' : 'Ver plantilla' }}
              <app-icon name="external-link" [size]="12" />
            </a>
          }
          @if (row.enabled && row.template_id) {
            <p class="text-xs text-text-secondary">Se enviará con los datos reales del destinatario.</p>
          } @else if (!row.enabled) {
            <p class="text-xs text-text-secondary">Apagado: no se envía nada.</p>
          }
        </div>
      }
    </div>
  `,
})
export class TemplateAssignmentComponent {
  private readonly service = inject(TemplateAssignmentService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);

  readonly scope = input.required<TemplateAssignmentScope>();
  /** Record the flow belongs to; null while it does not exist yet. */
  readonly scopeRef = input<string | number | null>(null);
  readonly channels = input<TemplateChannel[]>(['email']);
  readonly label = input<string>('');
  readonly description = input<string>('');
  readonly disabled = input(false);
  /**
   * Deferred mode (no `scopeRef`): choice shown at first, e.g. the one of a
   * campaign being edited (QUI-1482). Later changes of this input are ignored.
   */
  readonly initial = input<TemplateAssignmentValue[]>([]);

  /** Every change (also in deferred mode). */
  readonly valueChange = output<TemplateAssignmentValue[]>();

  readonly loading = signal(true);
  private readonly state = signal<ChannelState[]>([]);
  readonly rows = computed(() => this.state());

  constructor() {
    effect(() => {
      const channels = this.channels();
      const scope = this.scope();
      const ref = this.scopeRef();
      untracked(() => this.load(scope, channels, ref));
    });
  }

  /**
   * The link goes to the channel tab of Configuración → Plantillas, whose guard
   * sends a role without access to another tab in silence: the link is shown
   * only when that tab opens.
   */
  canOpenTab(channel: TemplateChannel): boolean {
    return canOpenModuleTab(
      {
        id: channel,
        label: channel,
        permissionAnyOf: TEMPLATES_READ_PERMISSIONS[channel],
        panelUiPath: TEMPLATES_LEGACY_PANEL_PATHS[channel],
      },
      moduleTabAccess(this.injector),
    );
  }

  /** Creating or editing needs the channel's manage permission; reading alone only views. */
  canManageTab(channel: TemplateChannel): boolean {
    return canOpenModuleTab(
      {
        id: channel,
        label: channel,
        permissionAnyOf: TEMPLATES_MANAGE_PERMISSIONS[channel],
        panelUiPath: TEMPLATES_LEGACY_PANEL_PATHS[channel],
      },
      moduleTabAccess(this.injector),
    );
  }

  optionsFor(row: ChannelState): SelectorOption[] {
    return row.options.map((option) => ({ value: option.id, label: option.name }));
  }

  /** Current choice, e.g. to persist it after creating the record. */
  value(): TemplateAssignmentValue[] {
    return this.state().map(({ channel, template_id, enabled }) => ({
      channel,
      template_id,
      enabled,
    }));
  }

  /** Deferred mode: saves the local choice once the record exists. */
  async saveFor(scopeRef: string | number): Promise<void> {
    const ref = String(scopeRef);
    for (const value of this.value()) {
      if (!value.template_id) continue;
      await firstValueFrom(this.service.upsert(this.scope(), ref, value));
    }
  }

  onTemplate(channel: TemplateChannel, raw: string | number | null): void {
    const templateId = raw === null || raw === '' ? null : Number(raw);
    this.patch(channel, {
      template_id: templateId,
      enabled: templateId ? this.row(channel)?.enabled ?? false : false,
    });
  }

  onToggle(channel: TemplateChannel, enabled: boolean): void {
    this.patch(channel, { enabled });
  }

  private row(channel: TemplateChannel) {
    return this.state().find((row) => row.channel === channel);
  }

  private patch(channel: TemplateChannel, change: Partial<ChannelState>): void {
    const previous = this.row(channel);
    if (!previous) return;
    const next = { ...previous, ...change };
    this.setRow(next);
    this.valueChange.emit(this.value());

    const ref = this.scopeRef();
    if (ref === null || ref === undefined || ref === '') return;

    this.setRow({ ...next, saving: true });
    this.service
      .upsert(this.scope(), String(ref), {
        channel,
        template_id: next.template_id,
        enabled: next.enabled,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.setRow({ ...next, saving: false }),
        error: () => {
          this.setRow({ ...previous, saving: false });
          this.valueChange.emit(this.value());
          this.toast.error('No se pudo guardar la plantilla. Inténtalo de nuevo.');
        },
      });
  }

  private setRow(row: ChannelState): void {
    this.state.update((rows) => rows.map((r) => (r.channel === row.channel ? row : r)));
  }

  private load(
    scope: TemplateAssignmentScope,
    channels: TemplateChannel[],
    ref: string | number | null,
  ): void {
    const available = channels.filter((channel) => this.service.source(channel));
    const current = this.state();
    this.state.set(
      available.map((channel) => {
        const source = this.service.source(channel)!;
        const kept = current.find((row) => row.channel === channel);
        const start = kept ?? this.initial().find((value) => value.channel === channel);
        return {
          channel,
          toggleLabel: source.toggleLabel,
          selectorLabel: source.selectorLabel,
          manageRoute: source.manageRoute,
          options: kept?.options ?? [],
          template_id: start?.template_id ?? null,
          enabled: start?.enabled ?? false,
          saving: false,
        };
      }),
    );
    this.loading.set(true);

    let pending = available.length + (ref !== null && ref !== '' ? 1 : 0);
    const done = () => {
      pending -= 1;
      if (pending <= 0) this.loading.set(false);
    };
    if (!pending) this.loading.set(false);

    for (const channel of available) {
      this.service
        .source(channel)!
        .list(scope)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (options) => {
            const row = this.row(channel);
            if (row) this.setRow({ ...row, options });
            done();
          },
          error: () => done(),
        });
    }

    if (ref !== null && ref !== '') {
      this.service
        .list(scope, String(ref))
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (assignments) => {
            for (const assignment of assignments) {
              const row = this.row(assignment.channel);
              if (row) {
                this.setRow({
                  ...row,
                  template_id: assignment.template_id,
                  enabled: assignment.enabled,
                });
              }
            }
            done();
          },
          error: () => done(),
        });
    }
  }
}
