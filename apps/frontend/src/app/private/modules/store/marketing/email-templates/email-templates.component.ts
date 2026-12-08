import { Component, computed, inject, signal } from '@angular/core';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import {
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  InputsearchComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../shared/components';
import { EmailTemplateSummary } from './email-templates.interface';
import { EmailTemplatesService } from './email-templates.service';

/** QUI-1131 · Plantillas de correo (list), the Correo tab of Configuración → Plantillas (QUI-1199). */
import { templatesUrl } from '../../../../../shared/constants/templates-module.constant';
@Component({
  selector: 'app-email-templates',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ButtonComponent,
    CardComponent,
    IconComponent,
    InputsearchComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
  ],
  template: `
    <div class="w-full">
      <div
        class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent"
      >
        <app-stats
          title="Plantillas"
          [value]="templates().length"
          smallText="Diseñadas en tu tienda"
          iconName="mail"
          iconBgColor="bg-sky-100"
          iconColor="text-sky-600"
          [loading]="loading()"
        ></app-stats>
        <app-stats
          title="Con datos del negocio"
          [value]="withVariablesCount()"
          smallText="Usan variables"
          iconName="layout-template"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-600"
          [loading]="loading()"
        ></app-stats>
      </div>

      <div class="md:space-y-4">
        <app-card
          [responsive]="true"
          [padding]="false"
          customClasses="md:min-h-[600px]"
        >
          <div
            class="sticky top-[99px] z-10 -mt-[5px] bg-background px-2 py-1.5 md:static md:mt-0 md:border-b md:border-border md:bg-transparent md:px-6 md:py-4"
          >
            <div
              class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4"
            >
              <h2
                class="text-[13px] font-semibold tracking-wide text-text-secondary md:text-lg md:font-semibold md:tracking-normal md:text-text-primary"
              >
                Plantillas de correo
                <span
                  class="font-normal text-text-secondary/50 md:font-semibold md:text-text-primary"
                >
                  ({{ templates().length }})
                </span>
              </h2>

              <div class="flex w-full items-center gap-2 md:w-auto">
                <app-inputsearch
                  class="flex-1 rounded-[10px] shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:w-64 md:shadow-none"
                  size="sm"
                  placeholder="Buscar plantillas..."
                  [debounceTime]="500"
                  [formControl]="searchControl"
                  (searchChange)="onSearch($event)"
                ></app-inputsearch>
                <app-button
                  variant="outline"
                  size="md"
                  customClasses="w-10 sm:w-11 !px-0 bg-surface shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:shadow-none !rounded-[10px] shrink-0"
                  title="Nueva plantilla"
                  (clicked)="create()"
                >
                  <app-icon slot="icon" name="plus" [size]="18"></app-icon>
                </app-button>
              </div>
            </div>
          </div>

          <div class="px-2 pb-2 pt-3 md:p-4">
            <app-responsive-data-view
              [data]="templates()"
              [columns]="columns"
              [actions]="actions"
              [cardConfig]="cardConfig"
              [loading]="loading()"
              [sortable]="true"
              emptyIcon="mail"
              [emptyTitle]="search() ? 'Sin resultados' : 'Aún no tienes plantillas'"
              [emptyDescription]="
                search()
                  ? 'Ninguna plantilla coincide con la búsqueda.'
                  : 'Diseña correos con tu logo, imágenes y los datos de tus clientes.'
              "
              emptyActionText="Crear plantilla"
              emptyActionIcon="plus"
              [showEmptyAction]="!search()"
              [showEmptyClearFilters]="!!search()"
              (rowClick)="edit($event)"
              (emptyActionClick)="create()"
              (emptyClearFiltersClick)="clearSearch()"
            ></app-responsive-data-view>
          </div>
        </app-card>
      </div>
    </div>
  `,
})
export class EmailTemplatesComponent {
  private readonly service = inject(EmailTemplatesService);
  private readonly router = inject(Router);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);

  protected readonly templates = signal<EmailTemplateSummary[]>([]);
  protected readonly loading = signal(true);
  protected readonly search = signal('');
  protected readonly withVariablesCount = computed(
    () => this.templates().filter((t) => t.variables.length > 0).length,
  );

  protected readonly searchControl = new FormControl('', { nonNullable: true });

  protected readonly columns: TableColumn[] = [
    {
      key: 'name',
      label: 'Plantilla',
      sortable: true,
      priority: 1,
      cellClass: () =>
        'font-semibold text-[var(--color-text-primary)] md:text-[var(--color-primary)]',
    },
    { key: 'subject', label: 'Asunto', sortable: true, priority: 2 },
    {
      key: 'has_design',
      label: 'Tipo',
      sortable: false,
      priority: 2,
      align: 'center',
      badge: true,
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        colorFn: (value: boolean) => (value ? '#1e8e4e' : '#6b7280'),
      },
      badgeTransform: (value: boolean) => (value ? 'Diseño visual' : 'HTML'),
    },
    {
      key: 'variables',
      label: 'Variables',
      sortable: false,
      priority: 3,
      align: 'center',
      transform: (value: string[]) => String(value?.length ?? 0),
    },
    {
      key: 'updated_at',
      label: 'Actualizada',
      sortable: true,
      priority: 2,
      transform: (value: string) => this.formatDate(value),
    },
  ];

  protected readonly actions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'pencil',
      variant: 'ghost',
      action: (row: EmailTemplateSummary) => this.edit(row),
    },
    {
      label: 'Duplicar',
      icon: 'copy',
      variant: 'ghost',
      action: (row: EmailTemplateSummary) => void this.duplicate(row),
    },
    {
      label: 'Eliminar',
      icon: 'trash-2',
      variant: 'danger',
      action: (row: EmailTemplateSummary) => void this.remove(row),
    },
  ];

  protected readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'subject',
    avatarFallbackIcon: 'mail',
    avatarShape: 'square',
    detailKeys: [
      {
        key: 'has_design',
        label: 'Tipo',
        icon: 'palette',
        transform: (value: boolean) => (value ? 'Diseño visual' : 'HTML'),
      },
      {
        key: 'variables',
        label: 'Variables',
        icon: 'layout-template',
        transform: (value: string[]) => String(value?.length ?? 0),
      },
    ],
    footerKey: 'updated_at',
    footerLabel: 'Actualizada',
    footerTransform: (value: string) => this.formatDate(value),
  };

  constructor() {
    void this.load();
  }

  protected onSearch(value: string): void {
    this.search.set(value.trim());
    void this.load();
  }

  protected clearSearch(): void {
    this.searchControl.setValue('');
    this.onSearch('');
  }

  protected create(): void {
    void this.router.navigateByUrl(templatesUrl('email', 'new'));
  }

  protected edit(row: EmailTemplateSummary): void {
    void this.router.navigateByUrl(templatesUrl('email', row.id));
  }

  private async load(): Promise<void> {
    this.loading.set(true);
    try {
      const response = await firstValueFrom(this.service.list(this.search()));
      this.templates.set(response.data ?? []);
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    } finally {
      this.loading.set(false);
    }
  }

  private async duplicate(row: EmailTemplateSummary): Promise<void> {
    try {
      await firstValueFrom(this.service.duplicate(row.id));
      this.toast.success('Plantilla duplicada.');
      await this.load();
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    }
  }

  private async remove(row: EmailTemplateSummary): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Eliminar plantilla',
      message: `Se eliminará "${row.name}".`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    try {
      await firstValueFrom(this.service.remove(row.id));
      this.toast.success('Plantilla eliminada.');
      await this.load();
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    }
  }

  private formatDate(value?: string | null): string {
    if (!value) return '';
    return new Date(value).toLocaleString('es-CO', {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
  }
}
