import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import {
  AlertBannerComponent,
  ButtonComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  TextareaComponent,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { parseApiErrorAsync } from '../../../../../../../core/utils/parse-api-error';
import type {
  VendorSupportAdjustmentPayload,
  VendorSupportAdjustmentPreview,
  VendorSupportAdjustments,
  VendorSupportDocument,
} from '../../../../subscriptions/interfaces/fiscal-billing.interface';
import { FiscalBillingAdminService } from '../../../../subscriptions/services/fiscal-billing-admin.service';
import {
  ADJUSTMENT_CONCEPT_OPTIONS,
  closedDeclarationsWarning,
} from '../../vendor-support-document.constants';

const REASON_MIN = 5;

/**
 * QUI-1381 — anula o corrige un documento soporte aceptado con una nota de
 * ajuste. Primero se llena, luego se revisa lo que cambia y ahí se envía: los
 * valores los calcula el servidor. Si la última nota se rechazó, sale llena para
 * corregirla y reenviarla con el mismo número.
 */
@Component({
  selector: 'app-vendor-support-adjustment-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    AlertBannerComponent,
    ButtonComponent,
    CurrencyPipe,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    TextareaComponent,
  ],
  templateUrl: './vendor-support-adjustment-modal.component.html',
})
export class VendorSupportAdjustmentModalComponent {
  private readonly fiscal = inject(FiscalBillingAdminService);

  readonly isOpen = model<boolean>(false);
  readonly document = input<VendorSupportDocument | null>(null);
  readonly adjustments = input<VendorSupportAdjustments | null>(null);
  /** La DIAN respondió, bien o mal. */
  readonly sent = output<VendorSupportAdjustments>();
  /** El documento pudo cambiar en otra parte: hay que leerlo de nuevo. */
  readonly outdated = output<void>();

  readonly conceptOptions = ADJUSTMENT_CONCEPT_OPTIONS;

  readonly type = signal<'void' | 'partial'>('void');
  readonly concept = signal<string | null>(null);
  readonly reason = signal('');
  readonly amounts = signal<Record<number, number>>({});

  readonly preview = signal<VendorSupportAdjustmentPreview | null>(null);
  /** Lo mismo que se revisó es lo que se envía. */
  private reviewed: VendorSupportAdjustmentPayload | null = null;
  readonly busy = signal(false);
  readonly errorMessage = signal<string | null>(null);

  /** Rechazada o sin enviar: se corrige con su número. */
  private readonly openNote = computed(() => {
    const current = this.adjustments();
    return current?.notes.find((note) => note.id === current.open_note_id);
  });

  readonly title = computed(() => {
    const note = this.openNote();
    return note
      ? `Corregir nota de ajuste ${note.document_number}`
      : 'Nota de ajuste';
  });

  readonly subtitle = computed(() => {
    const number = this.adjustments()?.document_number;
    return number ? `Documento soporte ${number}` : '';
  });

  readonly lines = computed(() =>
    (this.adjustments()?.remaining.lines ?? [])
      .filter((line) => Number(line.remaining) > 0)
      .map((line) => ({
        ...line,
        exceeded:
          (this.amounts()[line.index] ?? 0) > Number(line.remaining),
      })),
  );

  readonly canContinue = computed(() => {
    if (this.reason().trim().length < REASON_MIN) return false;
    if (this.type() === 'void') return true;
    return (
      !!this.concept() &&
      this.lines().some((line) => this.amounts()[line.index] > 0) &&
      !this.lines().some((line) => line.exceeded)
    );
  });

  readonly warning = computed(() =>
    closedDeclarationsWarning(
      this.preview()?.closed_declarations,
      'La nota de ajuste',
    ).trim(),
  );

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => this.start());
    });
  }

  private start(): void {
    const note = this.openNote();
    this.type.set(note?.type ?? 'void');
    this.concept.set(note?.type === 'partial' ? note.concept_code : null);
    this.reason.set(note?.reason ?? '');
    this.amounts.set(
      note?.type === 'partial'
        ? Object.fromEntries(
            note.lines.map((line) => [line.index, Number(line.amount)]),
          )
        : {},
    );
    this.preview.set(null);
    this.errorMessage.set(null);
  }

  setAmount(index: number, value: unknown): void {
    this.amounts.update((amounts) => ({
      ...amounts,
      [index]: Number(value) || 0,
    }));
  }

  back(): void {
    this.preview.set(null);
    this.errorMessage.set(null);
  }

  async review(): Promise<void> {
    const doc = this.document();
    if (!doc || this.busy() || !this.canContinue()) return;
    const payload: VendorSupportAdjustmentPayload = {
      type: this.type(),
      reason: this.reason().trim(),
      ...(this.type() === 'partial' && {
        concept_code: this.concept()!,
        lines: this.lines()
          .map(({ index }) => ({ index, amount: this.amounts()[index] ?? 0 }))
          .filter((line) => line.amount > 0),
      }),
    };
    this.busy.set(true);
    this.errorMessage.set(null);
    try {
      this.preview.set(
        await firstValueFrom(
          this.fiscal.previewVendorSupportAdjustment(doc.id, payload),
        ),
      );
      this.reviewed = payload;
    } catch (error) {
      this.errorMessage.set((await parseApiErrorAsync(error)).userMessage);
      this.outdated.emit();
    } finally {
      this.busy.set(false);
    }
  }

  async send(): Promise<void> {
    const doc = this.document();
    const preview = this.preview();
    if (!doc || !preview || !this.reviewed || this.busy()) return;
    this.busy.set(true);
    this.errorMessage.set(null);
    try {
      const current = await firstValueFrom(
        this.fiscal.sendVendorSupportAdjustment(doc.id, {
          ...this.reviewed,
          version: preview.version,
        }),
      );
      this.isOpen.set(false);
      this.sent.emit(current);
    } catch (error) {
      // Se vuelve al formulario: los valores se revisan otra vez antes de enviar.
      this.preview.set(null);
      this.errorMessage.set((await parseApiErrorAsync(error)).userMessage);
      this.outdated.emit();
    } finally {
      this.busy.set(false);
    }
  }
}
