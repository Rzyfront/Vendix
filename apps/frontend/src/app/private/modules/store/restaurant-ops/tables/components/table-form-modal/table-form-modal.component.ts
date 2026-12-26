import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  FormBuilder,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { takeUntilDestroyed, toObservable, toSignal } from '@angular/core/rxjs-interop';
import { catchError, debounceTime, of, switchMap, tap } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  StoreUserMultiSelectComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import {
  BulkCreateTablesDto,
  BulkTablesPreview,
  CreateTableDto,
  Table,
  TABLE_BULK_MAX,
  TableStatus,
  UpdateTableDto,
} from '../../interfaces';
import { TablesService } from '../../services/tables.service';

const STATUS_OPTIONS: SelectorOption[] = [
  { value: 'available', label: 'Disponible' },
  { value: 'occupied', label: 'Ocupada' },
  { value: 'reserved', label: 'Reservada' },
  { value: 'cleaning', label: 'Limpieza' },
];

interface TableForm {
  name: FormControl<string>;
  zone: FormControl<string | null>;
  capacity: FormControl<number | null>;
  status: FormControl<TableStatus>;
  pos_x: FormControl<number | null>;
  pos_y: FormControl<number | null>;
  /**
   * Staff user ids assigned as waiters for this table. Mirrors the
   * optional `waiter_user_ids` field on CreateTableDto / UpdateTableDto;
   * `[]` means "no waiters assigned" on create and "clear all" on update.
   * The shared `app-store-user-multi-select` CVA binds directly to this
   * control and emits `number[]` on change.
   */
  waiter_user_ids: FormControl<number[]>;
  /**
   * QUI-899 — how many tables to create with this same configuration
   * (create mode only). 1 keeps the classic single-table create; >1 calls
   * the bulk endpoint and `name` becomes the optional base name.
   */
  quantity: FormControl<number>;
}

/**
 * Modal de alta/edición de mesa (Restaurant Suite — Fase 1 alignment).
 *
 * - Si `table` es null → alta. Submit emite `saved` con CreateTableDto.
 * - Si `table` tiene valor → edición. Submit emite `saved` con
 *   UpdateTableDto (solo los campos modificados).
 *
 * Sigue el patrón model-based de `app-modal` (sin directivas estructurales
 * legacy ni [hidden]; usa @if/@for de control flow).
 * Form tipado con strict null en los controles.
 */
@Component({
  selector: 'app-table-form-modal',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    IconComponent,
    StoreUserMultiSelectComponent,
  ],
  templateUrl: './table-form-modal.component.html',
  styleUrl: './table-form-modal.component.scss',
})
export class TableFormModalComponent {
  private readonly fb = inject(FormBuilder);
  private readonly tablesService = inject(TablesService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = input(false);
  readonly table = input<Table | null>(null);
  readonly loadingInput = input(false, { alias: 'loading' });
  readonly internalLoading = signal(false);
  readonly loading = computed(
    () => this.loadingInput() || this.internalLoading(),
  );

  readonly isOpenChange = output<boolean>();
  readonly saved = output<
    CreateTableDto | UpdateTableDto | BulkCreateTablesDto
  >();

  readonly isEditMode = computed(() => this.table() != null);
  readonly title = computed(() =>
    this.isEditMode() ? `Editar mesa: ${this.table()?.name ?? ''}` : 'Nueva mesa',
  );

  readonly form: FormGroup<TableForm> = this.fb.group<TableForm>({
    name: this.fb.nonNullable.control('', {
      validators: [Validators.required, Validators.maxLength(100)],
    }),
    zone: this.fb.control<string | null>(null),
    capacity: this.fb.control<number | null>(null, {
      validators: [Validators.min(1)],
    }),
    status: this.fb.nonNullable.control<TableStatus>('available'),
    pos_x: this.fb.control<number | null>(null),
    pos_y: this.fb.control<number | null>(null),
    waiter_user_ids: this.fb.nonNullable.control<number[]>([]),
    quantity: this.fb.nonNullable.control<number>(1, {
      validators: [
        Validators.required,
        Validators.min(1),
        Validators.max(TABLE_BULK_MAX),
        Validators.pattern(/^\d+$/),
      ],
    }),
  });

  readonly bulkMax = TABLE_BULK_MAX;
  private readonly quantityValue = toSignal(
    this.form.controls.quantity.valueChanges,
    { initialValue: this.form.controls.quantity.value },
  );
  /** Requested batch size (create mode); invalid input counts as 1. */
  readonly quantity = computed(() => {
    const n = Number(this.quantityValue());
    return Number.isInteger(n) && n >= 1 ? n : 1;
  });
  readonly isBulk = computed(() => !this.isEditMode() && this.quantity() > 1);
  readonly submitLabel = computed(() => {
    if (this.isEditMode()) return 'Guardar cambios';
    return this.isBulk() ? `Crear ${this.quantity()} mesas` : 'Crear mesa';
  });

  private readonly nameValue = toSignal(this.form.controls.name.valueChanges, {
    initialValue: this.form.controls.name.value,
  });
  /** Se sube para volver a pedir los nombres (p. ej. si otra persona creó mesas). */
  private readonly previewVersion = signal(0);
  /** QUI-1386 — qué nombres se van a crear; `null` mientras no se sabe. */
  readonly bulkPreview = signal<BulkTablesPreview | null>(null);
  private readonly previewRequest = computed(() => {
    const quantity = this.quantity();
    const prefix = (this.nameValue() ?? '').trim();
    const version = this.previewVersion();
    return this.isOpen() && this.isBulk() && quantity <= TABLE_BULK_MAX
      ? { quantity, prefix, version }
      : null;
  });

  readonly statusOptions: SelectorOption[] = STATUS_OPTIONS;

  constructor() {
    toObservable(this.previewRequest)
      .pipe(
        tap(() => this.bulkPreview.set(null)),
        debounceTime(250),
        switchMap((request) =>
          request
            ? this.tablesService
                .previewBulk(request.quantity, request.prefix || undefined)
                // Sin vista previa se puede crear igual: el servidor numera.
                .pipe(catchError(() => of(null)))
            : of(null),
        ),
        takeUntilDestroyed(),
      )
      .subscribe((preview) => this.bulkPreview.set(preview));

    // Sincroniza el form cada vez que la mesa a editar cambia (crear ↔ editar).
    // Resuelve el caso donde el modal ya está abierto y la mesa a editar
    // cambia de null (alta) a un valor (edición) o viceversa.
    effect(() => {
      this.table();
      // `syncFromTable` resetea el form y el selector CVA reacciona; dentro del
      // effect, leer la señal del selector (por `writeValue`) volvería a
      // dispararlo con meseros asignados. Solo la mesa debe rastrearse.
      untracked(() => this.syncFromTable());
    });

    // In a batch the name is only the base ("Mesa" when empty), so it stops
    // being required; a single table still needs its own name.
    effect(() => {
      const nameControl = this.form.controls.name;
      if (this.isBulk()) {
        nameControl.removeValidators(Validators.required);
      } else {
        nameControl.addValidators(Validators.required);
      }
      nameControl.updateValueAndValidity({ emitEvent: false });
    });
  }

  /**
   * Llamado por el template cada vez que se abre el modal o cambia
   * la mesa a editar. Reusa el form para evitar leaks de estado entre
   * modal-create y modal-edit.
   */
  syncFromTable(): void {
    const t = this.table();
    if (t) {
      this.form.reset({
        name: t.name,
        zone: t.zone,
        capacity: t.capacity,
        status: t.status,
        pos_x: t.pos_x,
        pos_y: t.pos_y,
        waiter_user_ids: t.waiter_user_ids ?? [],
        quantity: 1,
      });
    } else {
      this.form.reset({
        name: '',
        zone: null,
        capacity: null,
        status: 'available',
        pos_x: null,
        pos_y: null,
        waiter_user_ids: [],
        quantity: 1,
      });
    }
  }

  onCancel(): void {
    this.isOpenChange.emit(false);
  }

  onSubmit(): void {
    // Un doble clic o un segundo Enter no crea el grupo dos veces.
    if (this.loading()) return;
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const raw = this.form.getRawValue();
    const t = this.table();
    if (t) {
      const dto: UpdateTableDto = {
        name: raw.name,
        zone: raw.zone ?? undefined,
        capacity: raw.capacity ?? undefined,
        status: raw.status,
        pos_x: raw.pos_x ?? undefined,
        pos_y: raw.pos_y ?? undefined,
        // Solo viaja si el usuario tocó los meseros: omitirlo conserva la
        // asignación guardada, mientras que `[]` la borra.
        waiter_user_ids: this.form.controls.waiter_user_ids.dirty
          ? raw.waiter_user_ids
          : undefined,
      };
      this.internalLoading.set(true);
      this.tablesService
        .update(t.id, dto)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.internalLoading.set(false);
            this.toastService.success('Mesa actualizada');
            this.saved.emit(dto);
            this.isOpenChange.emit(false);
          },
          error: (err: unknown) => {
            this.internalLoading.set(false);
            this.toastService.error(
              typeof err === 'string' ? err : 'Error al actualizar la mesa',
            );
          },
        });
      return;
    }
    if (this.isBulk()) {
      this.submitBulk(raw);
      return;
    }
    const dto: CreateTableDto = {
      name: raw.name,
      zone: raw.zone ?? undefined,
      capacity: raw.capacity ?? undefined,
      status: raw.status,
      pos_x: raw.pos_x ?? undefined,
      pos_y: raw.pos_y ?? undefined,
      waiter_user_ids: raw.waiter_user_ids,
    };
    this.internalLoading.set(true);
    this.tablesService
      .create(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.internalLoading.set(false);
          this.toastService.success('Mesa creada');
          this.saved.emit(dto);
          this.isOpenChange.emit(false);
        },
        error: (err: unknown) => {
          this.internalLoading.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al crear la mesa',
          );
        },
      });
  }

  /** QUI-899 — create `quantity` tables with the same configuration. */
  private submitBulk(raw: ReturnType<FormGroup<TableForm>['getRawValue']>): void {
    const dto: BulkCreateTablesDto = {
      quantity: this.quantity(),
      name_prefix: raw.name.trim() || undefined,
      zone: raw.zone ?? undefined,
      capacity: raw.capacity ?? undefined,
      status: raw.status,
      pos_x: raw.pos_x ?? undefined,
      pos_y: raw.pos_y ?? undefined,
      waiter_user_ids: raw.waiter_user_ids,
      expected_first_name: this.bulkPreview()?.first_name,
    };
    this.internalLoading.set(true);
    this.tablesService
      .bulkCreate(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.internalLoading.set(false);
          this.toastService.success(
            `${result.count} mesas creadas: ${result.first_name} a ${result.last_name}`,
          );
          this.saved.emit(dto);
          this.isOpenChange.emit(false);
        },
        error: (err: unknown) => {
          this.internalLoading.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al crear las mesas',
          );
          this.previewVersion.update((v) => v + 1);
        },
      });
  }
}
