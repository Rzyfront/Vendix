import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  WritableSignal,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { Observable, Subscription, map, startWith, switchMap, timer } from 'rxjs';

import type { PendingItem } from '../../../../core/models/fiscal-pending.model';
import { readPendingFromDetails } from '../../../../core/models/fiscal-pending.model';
import { extractApiErrorMessage } from '../../../../core/utils/api-error-handler';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { DIAN_API_CONTEXT, DianConfigApiService } from '../../../services/dian';
import { BadgeComponent, type BadgeVariant } from '../../badge/badge.component';
import { ButtonComponent } from '../../button/button.component';
import { CardComponent } from '../../card/card.component';
import { ConfirmationModalComponent } from '../../confirmation-modal/confirmation-modal.component';
import { FiscalPendingListComponent } from '../../fiscal-pending-list/fiscal-pending-list.component';
import { IconComponent } from '../../icon/icon.component';
import { InputComponent } from '../../input/input.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../selector/selector.component';
import { DIAN_ENABLEMENT_STATUS_LABELS } from '../fiscal-readiness.interface';
import type {
  SupportTestNumbering,
  SupportTestSetComposition,
  SupportTestSetKindCounts,
  SupportTestSetResults,
  SupportTestSetRow,
  SupportTestSetRowStatus,
} from './support-test-set.interface';

const POLL_INTERVAL_MS = 5000;
/** ~15 min: el envío espera a que la DIAN registre los documentos antes de las notas. */
const MAX_POLL_ATTEMPTS = 180;
/** Igual que `SUPPORT_TEST_SET_MAX_PER_KIND` del backend. */
const MAX_PER_KIND = 50;

/** Un `input type=number` devuelve texto; el valor inicial llega como número. */
type NumberField = string | number | null;

/**
 * Set de pruebas de DOCUMENTO SOPORTE. Lo usan tienda, organización, consola de
 * tiendas y plataforma: el rail lo decide `DIAN_API_CONTEXT`.
 */
@Component({
  selector: 'app-dian-support-test-set-panel',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    ConfirmationModalComponent,
    FiscalPendingListComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './dian-support-test-set-panel.component.html',
})
export class DianSupportTestSetPanelComponent {
  readonly configId = input.required<number | null>();
  /** Cambió algo en el servidor: el host recarga su estado. */
  readonly changed = output<void>();

  private readonly api = inject(DianConfigApiService);
  private readonly context = inject(DIAN_API_CONTEXT);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly KIND_LABELS: Record<SupportTestSetRow['kind'], string> = {
    support_document: 'Documento soporte',
    support_adjustment_note: 'Nota de ajuste',
  };
  protected readonly ROW_STATUS: Record<
    SupportTestSetRowStatus,
    { label: string; variant: BadgeVariant }
  > = {
    accepted: { label: 'Aceptado', variant: 'success' },
    rejected: { label: 'Rechazado', variant: 'error' },
    pending: { label: 'En validación', variant: 'warning' },
    held: { label: 'Por enviar', variant: 'neutral' },
    not_received: { label: 'Sin respuesta de la DIAN', variant: 'error' },
    not_sent: { label: 'No enviado', variant: 'neutral' },
  };

  readonly data = signal<SupportTestSetResults | null>(null);
  readonly loadError = signal<string | null>(null);
  readonly errorText = signal<string | null>(null);
  readonly noticeText = signal<string | null>(null);
  readonly missing = signal<PendingItem[]>([]);
  readonly sending = signal(false);
  readonly checking = signal(false);
  readonly sendingNotes = signal(false);
  readonly discarding = signal(false);
  readonly savingNumbering = signal(false);
  readonly numberingFormOpen = signal(false);
  readonly sendConfirmVisible = signal(false);
  readonly discardConfirmVisible = signal(false);

  readonly form = new FormGroup({
    support_documents: new FormControl<NumberField>(null),
    adjustment_notes: new FormControl<NumberField>(null),
    min_support_documents: new FormControl<NumberField>(null),
    min_adjustment_notes: new FormControl<NumberField>(null),
    resolution_id: new FormControl<NumberField>(null),
  });

  readonly numberingForm = new FormGroup({
    resolution_number: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.maxLength(100)],
    }),
    prefix: new FormControl('', {
      nonNullable: true,
      validators: [
        Validators.required,
        Validators.pattern(/^\s*[A-Za-z0-9]{1,10}\s*$/),
      ],
    }),
    range_from: new FormControl<NumberField>(null, [
      Validators.required,
      Validators.min(1),
    ]),
    range_to: new FormControl<NumberField>(null, [
      Validators.required,
      Validators.min(1),
    ]),
    valid_from: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    valid_to: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required],
    }),
  });

  /** Los formularios no son señales: este puente mantiene vivo el botón. */
  private readonly formValue = toSignal(
    this.form.valueChanges.pipe(
      startWith(null),
      map(() => this.form.getRawValue()),
    ),
    { initialValue: this.form.getRawValue() },
  );

  private loadSubscription: Subscription | null = null;
  private pollSubscription: Subscription | null = null;

  readonly canRun = computed(() => this.context.capabilities().runTestSet);
  readonly set = computed(() => this.data()?.support_set ?? null);
  readonly rows = computed(() => this.set()?.rows ?? []);
  readonly hasTestSetId = computed(() => !!this.data()?.test_set_id);
  readonly approved = computed(() =>
    ['test_set_passed', 'enabled'].includes(this.data()?.enablement_status ?? ''),
  );
  readonly inProduction = computed(
    () => this.data()?.environment === 'production',
  );
  readonly hasBatch = computed(() => {
    const last = this.data()?.last_result;
    return !!last && last.abandoned !== true && this.rows().length > 0;
  });
  /** La DIAN recibió algo de este envío: hay qué consultar. */
  readonly canCheck = computed(
    () => this.hasBatch() && !!this.data()?.last_result?.zip_key,
  );
  /** Hay un envío sin veredicto: no se manda otro encima. */
  readonly waiting = computed(
    () => this.canCheck() && this.data()?.last_result?.pending === true,
  );
  readonly busy = computed(
    () =>
      this.sending() ||
      this.checking() ||
      this.sendingNotes() ||
      this.discarding() ||
      this.savingNumbering(),
  );

  readonly statusLabel = computed(() => {
    const status = this.data()?.enablement_status;
    return status ? (DIAN_ENABLEMENT_STATUS_LABELS[status] ?? status) : null;
  });
  readonly statusVariant = computed<BadgeVariant>(() => {
    if (this.approved()) return 'success';
    return this.data()?.enablement_status === 'testing' ? 'warning' : 'neutral';
  });

  readonly counts = computed(() => {
    const set = this.set();
    if (!set) return [];
    return [
      {
        label: 'Documentos soporte',
        text: this.describe(set.documents, set.composition.min_support_documents),
      },
      {
        label: 'Notas de ajuste',
        text: this.describe(set.notes, set.composition.min_adjustment_notes),
      },
    ];
  });

  readonly numberings = computed<SupportTestNumbering[]>(
    () => this.set()?.test_numberings ?? [],
  );
  readonly numberingOptions = computed<SelectorOption[]>(() =>
    this.numberings().map((row) => ({
      value: row.id,
      label: `${row.prefix} · ${row.range_from} a ${row.range_to}`,
      description: `Quedan ${row.available} números`,
    })),
  );
  readonly numberingFormVisible = computed(
    () => this.numberingFormOpen() || this.numberings().length === 0,
  );

  readonly selectedNumbering = computed(() => {
    const id = Number(this.formValue().resolution_id);
    return this.numberings().find((row) => row.id === id) ?? null;
  });

  readonly composition = computed<SupportTestSetComposition | null>(() => {
    const value = this.formValue();
    const read = (raw: NumberField) =>
      raw === null || raw === '' ? NaN : Number(raw);
    const composition = {
      support_documents: read(value.support_documents),
      adjustment_notes: read(value.adjustment_notes),
      min_support_documents: read(value.min_support_documents),
      min_adjustment_notes: read(value.min_adjustment_notes),
    };
    const valid = Object.values(composition).every(
      (n) => Number.isInteger(n) && n >= 0 && n <= MAX_PER_KIND,
    );
    return valid ? composition : null;
  });

  /** Qué falta para poder enviar, en palabras del usuario. */
  readonly sendProblem = computed<string | null>(() => {
    const c = this.composition();
    if (!c) {
      return `Escribe las cuatro cantidades, con números enteros hasta ${MAX_PER_KIND}.`;
    }
    if (c.support_documents < 1 || c.min_support_documents < 1) {
      return 'El set necesita al menos un documento soporte.';
    }
    if (
      c.min_support_documents > c.support_documents ||
      c.min_adjustment_notes > c.adjustment_notes
    ) {
      return 'El mínimo aceptado no puede ser mayor que lo que se envía.';
    }
    const numbering = this.selectedNumbering();
    if (!numbering) {
      return this.numberings().length
        ? 'Elige la numeración de pruebas.'
        : 'Registra la numeración de pruebas que muestra el portal de la DIAN.';
    }
    if (numbering.available < c.support_documents + c.adjustment_notes) {
      return 'A esta numeración de pruebas no le quedan números suficientes.';
    }
    return null;
  });

  readonly sendMessage = computed(() => {
    const c = this.composition();
    const numbering = this.selectedNumbering();
    if (!c || !numbering) return '';
    return (
      `Se envían a la DIAN ${c.support_documents} documentos soporte y ${c.adjustment_notes} notas de ajuste de prueba. ` +
      `El set se da por aprobado con ${c.min_support_documents} documentos y ${c.min_adjustment_notes} notas aceptados. ` +
      `Se usa la resolución ${numbering.resolution_number}, prefijo ${numbering.prefix}, del ${numbering.range_from} al ${numbering.range_to}: ` +
      'confirma que es la de pruebas del portal y no tu numeración real, porque los números enviados no se recuperan. ' +
      'No crea compras ni movimientos en tu contabilidad.'
    );
  });

  /** Qué se puede afirmar de la aprobación, según lo que respondió la DIAN. */
  readonly approvalText = computed(() => {
    switch (this.set()?.approval) {
      case 'minimum':
        return 'La DIAN aceptó el mínimo de documentos que indicaste.';
      case 'unconfirmed':
        return 'La DIAN respondió que este set ya está aceptado, pero no ha aceptado ningún documento enviado desde Vendix.';
      default:
        return 'La DIAN aprobó el set de pruebas.';
    }
  });
  /** Falta que la persona lo confirme en el portal de la DIAN. */
  readonly needsConfirmation = computed(() =>
    ['minimum', 'unconfirmed'].includes(this.set()?.approval ?? ''),
  );
  /** El portal puede decir otra cosa: se corrigen los datos y se reenvía. */
  readonly canReopen = computed(
    () => this.needsConfirmation() && !this.inProduction() && this.canRun(),
  );
  readonly discardTitle = computed(() =>
    this.canReopen() ? 'Volver a pruebas' : 'Descartar envío',
  );
  readonly discardMessage = computed(
    () =>
      (this.canReopen()
        ? 'Podrás corregir los datos y enviar otro set. '
        : 'Podrás enviar otro set. ') +
      'Los números de prueba que ya se usaron no se recuperan.',
  );
  /** Un envío anterior ya había aprobado el set: sus rechazos no son problemas. */
  readonly resultVisible = computed(
    () =>
      this.rows().length > 0 &&
      !(this.approved() && this.set()?.approval === 'dian'),
  );
  /** Aprobado por el mínimo, lo que la DIAN no ha respondido se sigue consultando. */
  readonly checkVisible = computed(
    () =>
      this.canCheck() &&
      (!this.approved() ||
        (this.data()?.enablement_status === 'test_set_passed' &&
          !this.inProduction() &&
          this.resultVisible() &&
          this.rows().some((row) => row.status === 'pending'))),
  );

  constructor() {
    effect(() => {
      this.configId();
      untracked(() => {
        this.stopPolling();
        this.sending.set(false);
        this.data.set(null);
        this.form.reset();
        this.numberingForm.reset();
        this.clearMessages();
        this.reload();
      });
    });
  }

  reload(): void {
    const id = this.configId();
    this.loadSubscription?.unsubscribe();
    this.loadError.set(null);
    if (id === null) return;
    this.loadSubscription = this.api
      .getDianTestResults(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: unknown) => {
          const data = this.unwrap<SupportTestSetResults>(response);
          this.data.set(data);
          this.seedForm(data);
        },
        error: (error: unknown) =>
          this.loadError.set(extractApiErrorMessage(error)),
      });
  }

  askSend(): void {
    if (this.busy() || this.sendProblem()) return;
    this.clearMessages();
    this.sendConfirmVisible.set(true);
  }

  send(): void {
    this.sendConfirmVisible.set(false);
    const id = this.configId();
    const composition = this.composition();
    const numbering = this.selectedNumbering();
    if (id === null || !composition || !numbering || this.busy()) return;

    this.sending.set(true);
    this.api
      .runSupportTestSet(id, { ...composition, resolution_id: numbering.id })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: unknown) => {
          const job = this.unwrap<{ job_id?: string }>(response);
          if (job?.job_id) this.poll(id, job.job_id);
          else this.finishSending();
        },
        error: (error: unknown) => {
          this.sending.set(false);
          this.fail(error);
        },
      });
  }

  check(): void {
    this.act(this.checking, (id) => this.api.checkDianTestSetStatus(id));
  }

  sendNotes(): void {
    this.act(this.sendingNotes, (id) => this.api.transmitDeferredNotes(id));
  }

  discard(): void {
    this.discardConfirmVisible.set(false);
    this.act(this.discarding, (id) => this.api.abandonDianTestSet(id));
  }

  saveNumbering(): void {
    const id = this.configId();
    if (id === null || this.busy()) return;
    if (this.numberingForm.invalid) {
      this.numberingForm.markAllAsTouched();
      return;
    }
    const value = this.numberingForm.getRawValue();
    this.clearMessages();
    this.savingNumbering.set(true);
    this.api
      .createSupportTestNumbering(id, {
        ...value,
        range_from: Number(value.range_from),
        range_to: Number(value.range_to),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: unknown) => {
          const saved = this.unwrap<SupportTestNumbering>(response);
          this.savingNumbering.set(false);
          this.numberingFormOpen.set(false);
          this.numberingForm.reset();
          this.form.controls.resolution_id.setValue(saved?.id ?? null);
          this.reload();
          this.changed.emit();
        },
        error: (error: unknown) => {
          this.savingNumbering.set(false);
          this.fail(error);
        },
      });
  }

  /** Acción corta sobre el envío ya hecho: ejecuta, recarga y avisa al host. */
  private act(
    flag: WritableSignal<boolean>,
    call: (id: number) => Observable<unknown>,
  ): void {
    const id = this.configId();
    if (id === null || this.busy()) return;
    this.clearMessages();
    flag.set(true);
    call(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          flag.set(false);
          this.reload();
          this.changed.emit();
        },
        error: (error: unknown) => {
          flag.set(false);
          this.fail(error);
        },
      });
  }

  private poll(id: number, job_id: string): void {
    this.stopPolling();
    let attempts = 0;
    this.pollSubscription = timer(POLL_INTERVAL_MS, POLL_INTERVAL_MS)
      .pipe(
        switchMap(() => this.api.getDianTestSetJob(id, job_id)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (response: unknown) => {
          const job = this.unwrap<{ status?: string; error?: string }>(response);
          if (job?.status === 'completed') {
            this.finishSending();
            return;
          }
          if (job?.status === 'failed') {
            this.finishSending();
            this.errorText.set(job.error ?? 'No se pudo completar el envío.');
            return;
          }
          if (++attempts >= MAX_POLL_ATTEMPTS) {
            this.finishSending();
            this.noticeText.set(
              'El envío sigue en curso. Vuelve en unos minutos y consulta el resultado; no lo envíes otra vez.',
            );
          }
        },
        error: () => {
          this.finishSending();
          this.noticeText.set(
            'Se perdió la conexión mientras se enviaba. Consulta el resultado antes de volver a enviar.',
          );
        },
      });
  }

  private finishSending(): void {
    this.stopPolling();
    this.sending.set(false);
    this.reload();
    this.changed.emit();
  }

  private stopPolling(): void {
    this.pollSubscription?.unsubscribe();
    this.pollSubscription = null;
  }

  /** Propone lo último enviado (o el valor inicial) sin pisar lo escrito. */
  private seedForm(data: SupportTestSetResults | null): void {
    const set = data?.support_set;
    if (!set) return;
    const { resolution_id, ...quantities } = this.form.controls;
    for (const key of Object.keys(quantities) as (keyof typeof quantities)[]) {
      if (quantities[key].pristine) quantities[key].setValue(set.composition[key]);
    }
    const rows = set.test_numberings;
    if (!rows.some((row) => row.id === Number(resolution_id.value))) {
      resolution_id.setValue(rows.length === 1 ? rows[0].id : null);
    }
  }

  private describe(counts: SupportTestSetKindCounts, minimum: number): string {
    const parts = [
      `${counts.accepted} aceptados (mínimo indicado: ${minimum})`,
      `${counts.rejected} rechazados`,
    ];
    if (counts.pending) parts.push(`${counts.pending} en validación`);
    if (counts.held) parts.push(`${counts.held} por enviar`);
    if (counts.not_sent) parts.push(`${counts.not_sent} sin enviar`);
    return parts.join(' · ');
  }

  private clearMessages(): void {
    this.errorText.set(null);
    this.noticeText.set(null);
    this.missing.set([]);
  }

  private fail(error: unknown): void {
    this.errorText.set(extractApiErrorMessage(error));
    this.missing.set(readPendingFromDetails(parseApiError(error).details));
  }

  private unwrap<T>(response: unknown): T | null {
    const envelope = response as { data?: T } | null;
    return envelope?.data ?? null;
  }
}
