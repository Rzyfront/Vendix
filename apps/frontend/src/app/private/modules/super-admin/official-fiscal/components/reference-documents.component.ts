import { Component, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  FileUploadDropzoneComponent,
  IconComponent,
  InputComponent,
  ItemListCardConfig,
  ModalComponent,
  ResponsiveDataViewComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import {
  describeFile,
  describeValidity,
} from '../../../../../shared/official-fiscal/official-fiscal.model';
import {
  AdminReferenceDocument,
  OfficialFiscalAdminService,
  SaveReferenceDocument,
} from '../official-fiscal.service';

const MAX_BYTES = 20 * 1024 * 1024;
const ACCEPT = '.pdf,.xlsx,.xls,.csv';

/** QUI-1208 — biblioteca: el súper admin sube y publica; las tiendas descargan. */
@Component({
  selector: 'app-reference-documents',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    FileUploadDropzoneComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    ResponsiveDataViewComponent,
  ],
  template: `
    @if (loadError(); as msg) {
      <app-alert-banner class="block mb-4" variant="danger" icon="alert-triangle" heading="No se pudieron cargar los documentos">
        {{ msg }}
        <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
      </app-alert-banner>
    }
    <app-card [padding]="false" overflow="visible">
      <div class="p-2 md:px-6 md:py-4 border-b border-border flex items-center justify-between gap-4">
        <div class="min-w-0">
          <h3 class="text-lg font-semibold text-text-primary">Documentos de referencia</h3>
          <p class="text-xs text-text-secondary mt-0.5">
            Las tiendas ven y descargan los publicados desde su configuración de impuestos.
          </p>
        </div>
        <app-button variant="primary" size="sm" (clicked)="openCreate()">
          <app-icon name="plus" [size]="16" slot="icon"></app-icon>
          Subir documento
        </app-button>
      </div>
      <div class="p-2 md:p-4">
        <app-responsive-data-view
          [columns]="columns"
          [data]="documents()"
          [actions]="actions"
          [cardConfig]="cardConfig"
          [loading]="loading()"
          emptyTitle="Sin documentos"
          emptyDescription="Sube decretos, resoluciones o tablas en PDF, Excel o CSV."
          emptyIcon="file-text"
          [showEmptyAction]="false"
        ></app-responsive-data-view>
      </div>
    </app-card>

    @if (isFormOpen()) {
      <app-modal
        [isOpen]="true"
        (isOpenChange)="isFormOpen.set(false)"
        size="md"
        [title]="editing() ? 'Editar documento' : 'Subir documento'"
        [subtitle]="editing() ? '' : 'Queda sin publicar hasta que lo publiques'"
      >
        <form [formGroup]="form" class="grid grid-cols-1 md:grid-cols-2 gap-4">
          @if (!editing()) {
            <app-file-upload-dropzone
              class="md:col-span-2"
              label="Elige el archivo"
              helperText="PDF, Excel o CSV de máximo 20 MB"
              [accept]="accept"
              [disabled]="saving()"
              (fileSelected)="onFile($event)"
              (fileRemoved)="file.set(null)"
            ></app-file-upload-dropzone>
          }
          @if (fileError(); as msg) {
            <p class="md:col-span-2 text-sm text-error" role="alert">{{ msg }}</p>
          }
          <app-input
            class="md:col-span-2"
            label="Nombre"
            placeholder="Ej: Tabla de retención en la fuente 2026"
            formControlName="title"
            [control]="form.controls.title"
            [required]="true"
            [maxlength]="200"
          ></app-input>
          <app-input
            label="Fuente"
            placeholder="Ej: DIAN, Decreto 572 de 2025"
            formControlName="source"
            [control]="form.controls.source"
            [required]="true"
            [maxlength]="255"
          ></app-input>
          <app-input
            label="Año"
            type="number"
            formControlName="year"
            [control]="form.controls.year"
            [required]="true"
          ></app-input>
          <app-input label="Vigente desde" type="date" formControlName="valid_from"></app-input>
          <app-input label="Vigente hasta" type="date" formControlName="valid_until" helperText="Vacío si sigue vigente."></app-input>
        </form>
        <div slot="footer" class="flex justify-end gap-3">
          <app-button variant="outline" (clicked)="isFormOpen.set(false)">Cancelar</app-button>
          <app-button
            variant="primary"
            [disabled]="status() !== 'VALID' || saving() || (!editing() && !file())"
            [loading]="saving()"
            (clicked)="save()"
          >Guardar documento</app-button>
        </div>
      </app-modal>
    }
  `,
})
export class ReferenceDocumentsComponent {
  private readonly api = inject(OfficialFiscalAdminService);
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);

  readonly accept = ACCEPT;
  readonly documents = signal<AdminReferenceDocument[]>([]);
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly isFormOpen = signal(false);
  readonly editing = signal<AdminReferenceDocument | null>(null);
  readonly file = signal<File | null>(null);
  readonly fileError = signal<string | null>(null);

  readonly form = new FormGroup({
    title: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.minLength(3)],
    }),
    source: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.minLength(2)],
    }),
    year: new FormControl<number | string | null>(null, [
      Validators.required,
      Validators.min(1990),
      Validators.max(2100),
    ]),
    valid_from: new FormControl('', { nonNullable: true }),
    valid_until: new FormControl('', { nonNullable: true }),
  });
  readonly status = toSignal(this.form.statusChanges, {
    initialValue: this.form.status,
  });

  readonly columns: TableColumn[] = [
    { key: 'title', label: 'Documento', sortable: true, priority: 1, grow: true },
    { key: 'source', label: 'Fuente', priority: 3 },
    { key: 'year', label: 'Año', sortable: true, priority: 2 },
    {
      key: 'valid_from',
      label: 'Vigencia',
      priority: 3,
      transform: (_value, item: AdminReferenceDocument) => describeValidity(item),
      defaultValue: 'Sin fecha límite',
    },
    {
      key: 'file_name',
      label: 'Archivo',
      priority: 4,
      transform: (_value, item: AdminReferenceDocument) => describeFile(item),
    },
    {
      key: 'is_published',
      label: 'Estado',
      priority: 1,
      badge: true,
      badgeConfig: { type: 'status', size: 'sm' },
      transform: (value) => (value ? 'Publicado' : 'Sin publicar'),
    },
  ];
  readonly actions: TableAction[] = [
    {
      label: 'Descargar',
      icon: 'download',
      variant: 'secondary',
      action: (item: AdminReferenceDocument) => this.download(item),
    },
    {
      label: (item: AdminReferenceDocument) =>
        item.is_published ? 'Dejar de publicar' : 'Publicar',
      icon: (item: AdminReferenceDocument) => (item.is_published ? 'eye-off' : 'eye'),
      variant: 'primary',
      action: (item: AdminReferenceDocument) => this.togglePublished(item),
    },
    {
      label: 'Editar',
      icon: 'edit',
      variant: 'info',
      opensDetail: true,
      action: (item: AdminReferenceDocument) => this.openEdit(item),
    },
    {
      label: 'Archivar',
      icon: 'trash-2',
      variant: 'danger',
      action: (item: AdminReferenceDocument) => this.archive(item),
    },
  ];
  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'title',
    subtitleKey: 'source',
    badgeKey: 'is_published',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: (value) => (value ? 'Publicado' : 'Sin publicar'),
    detailKeys: [
      { key: 'year', label: 'Año' },
      {
        key: 'valid_from',
        label: 'Vigencia',
        transform: (_value, item) => describeValidity(item),
      },
      {
        key: 'file_name',
        label: 'Archivo',
        transform: (_value, item) => describeFile(item),
      },
    ],
  };

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.api
      .getDocuments()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (documents) => {
          this.documents.set(documents);
          this.loading.set(false);
        },
        error: (err) => {
          this.loadError.set(this.errors.humanize(err, 'Inténtalo de nuevo.'));
          this.loading.set(false);
        },
      });
  }

  openCreate(): void {
    this.openForm(null);
  }

  openEdit(item: AdminReferenceDocument): void {
    this.openForm(item);
  }

  /** El servidor vuelve a comprobar tipo y peso; esto solo evita la espera. */
  onFile(file: File): void {
    const extension = file.name.toLowerCase().split('.').pop() ?? '';
    const allowed = ACCEPT.split(',').includes(`.${extension}`);
    this.fileError.set(
      !allowed
        ? 'Solo se aceptan archivos PDF, Excel o CSV.'
        : file.size > MAX_BYTES
          ? 'El archivo pesa más de 20 MB.'
          : null,
    );
    this.file.set(this.fileError() ? null : file);
  }

  save(): void {
    if (this.form.invalid || this.saving()) return;
    const raw = this.form.getRawValue();
    const dto: SaveReferenceDocument = { ...raw, year: Number(raw.year) };
    const editing = this.editing();
    const file = this.file();
    if (!editing && !file) return;
    this.saving.set(true);
    (editing
      ? this.api.updateDocument(editing.id, dto)
      : this.api.createDocument(dto, file as File)
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.isFormOpen.set(false);
          this.toast.success(
            editing ? 'Documento actualizado' : 'Documento subido. Publícalo para que lo vean las tiendas.',
          );
          this.load();
        },
        error: (err) => {
          this.saving.set(false);
          this.toast.error(this.errors.humanize(err, 'No se pudo guardar el documento.'));
        },
      });
  }

  togglePublished(item: AdminReferenceDocument): void {
    this.run(
      this.api.updateDocument(item.id, { is_published: !item.is_published }),
      item.is_published
        ? 'Las tiendas ya no ven este documento'
        : 'Publicado: las tiendas ya pueden descargarlo',
    );
  }

  async archive(item: AdminReferenceDocument): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Archivar documento',
      message: `«${item.title}» dejará de verse aquí y en las tiendas.`,
      confirmText: 'Archivar',
      confirmVariant: 'danger',
    });
    if (confirmed) this.run(this.api.archiveDocument(item.id), 'Documento archivado');
  }

  download(item: AdminReferenceDocument): void {
    this.api
      .getDownload(item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ url }) => window.open(url, '_blank', 'noopener'),
        error: (err) =>
          this.toast.error(this.errors.humanize(err, 'No se pudo descargar el documento.')),
      });
  }

  private openForm(item: AdminReferenceDocument | null): void {
    this.editing.set(item);
    this.file.set(null);
    this.fileError.set(null);
    this.form.reset({
      title: item?.title ?? '',
      source: item?.source ?? '',
      year: item?.year ?? null,
      valid_from: item?.valid_from?.slice(0, 10) ?? '',
      valid_until: item?.valid_until?.slice(0, 10) ?? '',
    });
    this.isFormOpen.set(true);
  }

  private run(request: ReturnType<OfficialFiscalAdminService['archiveDocument']>, done: string): void {
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.toast.success(done);
        this.load();
      },
      error: (err) =>
        this.toast.error(this.errors.humanize(err, 'No se pudo guardar el cambio.')),
    });
  }
}
