import {
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { map, startWith } from 'rxjs/operators';
import {
  FormBuilder,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';

import {
  CardComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
  SettingToggleComponent,
  StickyHeaderActionButton,
  StickyHeaderComponent,
  TaxInclusiveChipComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { CurrencyInputDirective } from '../../../../../../../shared/directives/currency-input.directive';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { TaxCategory } from '../../../../products/interfaces';
import { TaxesService } from '../../../../products/services/taxes.service';
import { catalogInclusiveDefault } from '../../../../products/utils/product-tax-inclusive.util';

import {
  AccessScheduleWindow,
  CreateGymPlanDto,
  GymPlan,
  UpdateGymPlanDto,
} from '../../interfaces';
import { MembershipPlansService } from '../../services';
import { PlanTaxSummaryComponent } from '../../components/plan-tax-summary/plan-tax-summary.component';
import {
  planTaxBlockReason,
  planTaxRate,
  previewPlanTax,
} from '../../utils/plan-tax.util';
import { AccessScheduleEditorComponent } from '../../components/access-schedule-editor/access-schedule-editor.component';
import { ListUrlStateService } from '../../../../../../../shared/services/list-url-state.service';

/** El selector no admite `null` como opción. */
const NO_TAX = 0;

interface PlanFormShape {
  code: FormControl<string>;
  name: FormControl<string>;
  description: FormControl<string>;
  price: FormControl<number | null>;
  currency: FormControl<string>;
  tax_category_id: FormControl<number>;
  tax_is_inclusive: FormControl<boolean>;
  duration_days: FormControl<number | null>;
  access_limit_per_period: FormControl<number | null>;
  class_limit_per_period: FormControl<number | null>;
  sort_order: FormControl<number | null>;
  is_active: FormControl<boolean>;
  benefits: FormControl<string>;
  access_schedule: FormControl<AccessScheduleWindow[]>;
}

@Component({
  selector: 'app-membership-plan-form-page',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    StickyHeaderComponent,
    CardComponent,
    InputComponent,
    SelectorComponent,
    SettingToggleComponent,
    TextareaComponent,
    IconComponent,
    CurrencyInputDirective,
    AccessScheduleEditorComponent,
    TaxInclusiveChipComponent,
    PlanTaxSummaryComponent,
  ],
  templateUrl: './plan-form-page.component.html',
})
export class MembershipPlanFormPageComponent implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly plansService = inject(MembershipPlansService);
  private readonly taxesService = inject(TaxesService);
  private readonly isVatBlocked = inject(AuthFacade).isVatBlocked;
  private readonly toastService = inject(ToastService);
  private readonly router = inject(Router);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  readonly isEditMode = signal(false);
  readonly planId = signal<number | null>(null);
  readonly isLoadingPlan = signal(false);
  readonly isSubmitting = signal(false);

  readonly currencyOptions: SelectorOption[] = [
    { value: 'COP', label: 'COP — Peso colombiano' },
    { value: 'USD', label: 'USD — Dólar' },
    { value: 'EUR', label: 'EUR — Euro' },
    { value: 'MXN', label: 'MXN — Peso mexicano' },
  ];

  readonly form: FormGroup<PlanFormShape> = this.fb.nonNullable.group<PlanFormShape>({
    code: this.fb.nonNullable.control('', {
      validators: [Validators.required, Validators.maxLength(60)],
    }),
    name: this.fb.nonNullable.control('', {
      validators: [Validators.required, Validators.maxLength(160)],
    }),
    description: this.fb.nonNullable.control(''),
    price: this.fb.nonNullable.control<number | null>(0, {
      validators: [Validators.min(0)],
    }),
    currency: this.fb.nonNullable.control('COP', {
      validators: [Validators.required],
    }),
    tax_category_id: this.fb.nonNullable.control<number>(NO_TAX),
    tax_is_inclusive: this.fb.nonNullable.control(false),
    duration_days: this.fb.nonNullable.control<number | null>(30, {
      validators: [Validators.required, Validators.min(1)],
    }),
    access_limit_per_period: this.fb.nonNullable.control<number | null>(null, {
      validators: [Validators.min(0)],
    }),
    class_limit_per_period: this.fb.nonNullable.control<number | null>(null, {
      validators: [Validators.min(0)],
    }),
    sort_order: this.fb.nonNullable.control<number | null>(0, {
      validators: [Validators.min(0)],
    }),
    is_active: this.fb.nonNullable.control(true),
    benefits: this.fb.nonNullable.control(''),
    access_schedule: this.fb.nonNullable.control<AccessScheduleWindow[]>([]),
  });

  private readonly formStatus = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );

  // ── Impuesto opcional ─────────────────────────────────────────────

  private readonly formValue = toSignal(
    this.form.valueChanges.pipe(map(() => this.form.getRawValue())),
    { initialValue: this.form.getRawValue() },
  );
  private readonly taxes = signal<TaxCategory[]>([]);
  /** El plan como está guardado (solo al editar). */
  private readonly saved = signal<GymPlan | null>(null);
  readonly taxesError = signal(false);

  private readonly selectedTaxId = computed(() =>
    Number(this.formValue().tax_category_id),
  );

  /** ¿Sigue el impuesto con el que se guardó el plan? */
  private readonly keepsSavedTax = computed(
    () => this.selectedTaxId() === (this.saved()?.tax_category_id ?? NO_TAX),
  );

  readonly taxOptions = computed<SelectorOption[]>(() => {
    const options: SelectorOption[] = [{ value: NO_TAX, label: 'Sin impuesto' }];
    for (const tax of this.taxes()) {
      const reason = planTaxBlockReason(tax, this.isVatBlocked());
      options.push({
        value: tax.id,
        label: reason ? `${tax.name} · ${reason}` : tax.name,
        disabled: !!reason,
      });
    }
    // Archivado o sin permiso para ver la lista: el plan conserva el suyo.
    const own = this.saved()?.tax_category_id;
    if (own && !this.taxes().some((tax) => tax.id === own)) {
      options.push({
        value: own,
        label: this.saved()?.tax_breakdown?.name ?? 'Impuesto actual',
      });
    }
    return options;
  });

  /** Impuesto elegido, con su tarifa. */
  readonly selectedTax = computed<{ name: string; rate: number } | null>(() => {
    const id = this.selectedTaxId();
    if (!id) return null;
    const tax = this.taxes().find((item) => item.id === id);
    if (tax) return { name: tax.name, rate: planTaxRate(tax) };
    const own = this.saved()?.tax_breakdown;
    return own ? { name: own.name, rate: own.rate_percent / 100 } : null;
  });

  /** El plan tiene un impuesto que hoy la tienda no puede cobrar. */
  readonly taxNotCharged = computed(
    () =>
      !!this.selectedTaxId() &&
      this.keepsSavedTax() &&
      !this.saved()?.tax_breakdown,
  );

  readonly taxPreview = computed(() => {
    const tax = this.selectedTax();
    if (!tax || this.taxNotCharged()) return null;
    const { price, tax_is_inclusive } = this.formValue();
    return previewPlanTax(Number(price ?? 0), tax.name, tax.rate, tax_is_inclusive);
  });

  /** El servicio del plan tiene otro impuesto: manda el del plan. */
  readonly otherProductTax = computed(() =>
    this.selectedTaxId()
      ? (this.saved()?.product_taxes ?? [])
          .filter((tax) => tax.id !== this.selectedTaxId())
          .map((tax) => tax.name)
          .join(', ')
      : '',
  );

  readonly taxInclusive = computed(() => this.formValue().tax_is_inclusive);

  /** Un impuesto recién elegido empieza con la regla de la tienda. */
  onTaxChange(value: string | number | null): void {
    const id = Number(value ?? NO_TAX);
    const saved = this.saved();
    const tax = this.taxes().find((item) => item.id === id);
    this.setTaxInclusive(
      id && id === saved?.tax_category_id
        ? !!saved.tax_is_inclusive
        : catalogInclusiveDefault(tax),
    );
  }

  setTaxInclusive(inclusive: boolean): void {
    this.form.controls.tax_is_inclusive.setValue(inclusive);
  }

  removeTax(): void {
    this.form.controls.tax_category_id.setValue(NO_TAX);
    this.setTaxInclusive(false);
  }

  private loadTaxes(): void {
    this.taxesService
      .getTaxCategories()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (taxes) => this.taxes.set(taxes ?? []),
        error: () => this.taxesError.set(true),
      });
  }

  /** Solo viaja lo que cambió: un plan sin tocar no manda nada del impuesto. */
  private taxPayload(): Pick<CreateGymPlanDto, 'tax_category_id' | 'tax_is_inclusive'> {
    const { tax_category_id, tax_is_inclusive } = this.form.getRawValue();
    const id = Number(tax_category_id) || null;
    const saved = this.saved();
    if (!id) return saved?.tax_category_id ? { tax_category_id: null } : {};
    return id === saved?.tax_category_id && tax_is_inclusive === !!saved.tax_is_inclusive
      ? {}
      : { tax_category_id: id, tax_is_inclusive };
  }

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const invalid = this.formStatus() !== 'VALID' || this.isLoadingPlan();
    return [
      {
        id: 'cancel',
        label: 'Cancelar',
        variant: 'outline',
        disabled: this.isSubmitting(),
      },
      {
        id: 'save',
        label: this.isEditMode() ? 'Guardar cambios' : 'Crear plan',
        icon: this.isEditMode() ? 'save' : 'plus',
        variant: 'primary',
        loading: this.isSubmitting(),
        disabled: invalid || this.isSubmitting(),
      },
    ];
  });

  ngOnInit(): void {
    this.loadTaxes();
    const id = this.route.snapshot.paramMap.get('id');
    if (id) {
      this.isEditMode.set(true);
      this.planId.set(Number(id));
      this.loadPlan(Number(id));
    }
  }

  private loadPlan(id: number): void {
    this.isLoadingPlan.set(true);
    this.plansService
      .getById(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (plan: GymPlan) => {
          this.saved.set(plan);
          this.form.patchValue({
            code: plan.code ?? '',
            name: plan.name ?? '',
            description: plan.description ?? '',
            price: Number(plan.price ?? 0),
            currency: plan.currency ?? 'COP',
            tax_category_id: plan.tax_category_id ?? NO_TAX,
            tax_is_inclusive: !!plan.tax_is_inclusive,
            duration_days: plan.duration_days ?? 30,
            access_limit_per_period: plan.access_limit_per_period ?? null,
            class_limit_per_period: plan.class_limit_per_period ?? null,
            sort_order: plan.sort_order ?? 0,
            is_active: plan.is_active ?? true,
            benefits: this.benefitsToText(plan.features),
            access_schedule: Array.isArray(plan.access_schedule)
              ? plan.access_schedule
              : [],
          });
          this.isLoadingPlan.set(false);
        },
        error: (err: unknown) => {
          this.toastService.error(
            typeof err === 'string' ? err : 'No se pudo cargar el plan',
          );
          this.isLoadingPlan.set(false);
          this.router.navigate(['/admin/memberships/plans'], { queryParams: this.listUrl.returnParams('/admin/memberships/plans') });
        },
      });
  }

  onHeaderAction(actionId: string): void {
    if (actionId === 'cancel') this.router.navigate(['/admin/memberships/plans'], { queryParams: this.listUrl.returnParams('/admin/memberships/plans') });
    else if (actionId === 'save') this.submit();
  }

  submit(): void {
    this.form.markAllAsTouched();
    if (this.form.invalid) {
      this.toastService.warning('Revisa los campos marcados antes de guardar');
      return;
    }

    const raw = this.form.getRawValue();
    const base: CreateGymPlanDto = {
      code: raw.code.trim(),
      name: raw.name.trim(),
      description: raw.description?.trim() || undefined,
      price: Number(raw.price ?? 0),
      currency: raw.currency,
      ...this.taxPayload(),
      duration_days: Number(raw.duration_days ?? 30),
      access_limit_per_period:
        raw.access_limit_per_period == null
          ? undefined
          : Number(raw.access_limit_per_period),
      class_limit_per_period:
        raw.class_limit_per_period == null
          ? undefined
          : Number(raw.class_limit_per_period),
      sort_order: Number(raw.sort_order ?? 0),
      is_active: raw.is_active,
      features: this.textToBenefits(raw.benefits),
      // Flat top-level field (parallel to `features`); the backend folds it into
      // `features.access_schedule` without touching `features.benefits`. Sending
      // the array — even empty — lets the user clear the schedule on edit.
      access_schedule: raw.access_schedule ?? [],
    };

    this.isSubmitting.set(true);
    const request$ = this.isEditMode()
      ? this.plansService.update(this.planId() as number, base as UpdateGymPlanDto)
      : this.plansService.create(base);

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.isSubmitting.set(false);
        this.toastService.success(
          this.isEditMode()
            ? 'Plan actualizado correctamente'
            : 'Plan creado correctamente',
        );
        this.router.navigate(['/admin/memberships/plans'], { queryParams: this.listUrl.returnParams('/admin/memberships/plans') });
      },
      error: (err: unknown) => {
        this.isSubmitting.set(false);
        this.toastService.error(
          typeof err === 'string'
            ? err
            : this.isEditMode()
              ? 'Error al actualizar el plan'
              : 'Error al crear el plan',
        );
      },
    });
  }

  /** Convert stored `features.benefits` (string[]) into a newline textarea value. */
  private benefitsToText(features: GymPlan['features']): string {
    const benefits = (features as { benefits?: unknown } | null)?.benefits;
    if (Array.isArray(benefits)) {
      return benefits.map((b) => String(b)).join('\n');
    }
    return '';
  }

  /** Convert the newline textarea into `{ benefits: string[] }` or undefined. */
  private textToBenefits(text: string): Record<string, unknown> | undefined {
    const lines = (text ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return lines.length > 0 ? { benefits: lines } : undefined;
  }
}
