import { Component, computed, inject, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  AccountSelectComponent,
  BadgeComponent,
  ButtonComponent,
  DialogService,
  IconComponent,
  InputComponent,
} from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  AdjustmentApproval,
  AdjustmentChoice,
  AdjustmentProposal,
  ReconciliationAdjustments,
  ReconciliationReviewLine,
  WithheldBy,
} from '../../interfaces/accounting.interface';
import { computeNitDv } from '../../../../../../shared/utils/nit.util';
import { parseMoneyField } from './money-field.util';

type MoneyValue = number | string | null;

/** Lo que la persona escribió del soporte para una parte del descuento. */
interface PartRow {
  concept: string;
  label: string;
  value: MoneyValue;
  amount: number;
  account_id: number | null;
}

/** Una propuesta con lo que la persona cambió en ella. */
interface ProposalCard {
  proposal: AdjustmentProposal;
  lines: { line: ReconciliationReviewLine; amount: number; included: boolean }[];
  /** Se pueden dejar movimientos por fuera. */
  editable: boolean;
  amount: number;
  account_id: number | null;
  /** Vacío si va a una sola cuenta. */
  parts: PartRow[];
  /** Lo que falta por repartir; negativo si se pasó. */
  left: number;
  /** Quien retuvo; `null` si no hay retenciones. */
  withheld_by: WithheldBy | null;
  ready: boolean;
}

/** NIT de 9 dígitos, con o sin puntos; si trae el dígito, debe ser el suyo. */
const isNit = (value: string): boolean => {
  const [number, dv] = value.trim().split(/\s*-\s*/);
  const digits = number.replace(/[.\s]/g, '');
  return /^\d{9}$/.test(digits) && (!dv || dv === computeNitDv(digits));
};

const isHolder = ({ name, tax_id }: WithheldBy): boolean =>
  name.trim() !== '' && isNit(tax_id);

const cents = (value: number): number => Math.round(value * 100);

/**
 * QUI-1330 (E3) — ajustes sugeridos, uno por concepto con su detalle. Nada se
 * contabiliza hasta que una persona con permiso lo aprueba.
 */
@Component({
  selector: 'vendix-reconciliation-adjustments',
  standalone: true,
  host: { class: 'block' },
  imports: [
    AccountSelectComponent,
    BadgeComponent,
    ButtonComponent,
    DatePipe,
    FormsModule,
    IconComponent,
    InputComponent,
  ],
  template: `
    @if (needsApprover() && cards().length > 0) {
      <p class="mb-3 text-sm text-text-secondary" data-testid="needs-approver">
        Solo el dueño o el contador pueden aprobar ajustes.
      </p>
    }
    @if (canApprove() && cards().length > 1) {
      <div
        class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-border bg-surface px-3 py-2"
      >
        <label class="flex min-h-11 cursor-pointer items-center gap-3 text-sm text-text-primary">
          <input
            type="checkbox"
            class="h-5 w-5 accent-primary"
            [checked]="allSelected()"
            [disabled]="bulk().length === 0"
            (change)="toggleAll()"
          />
          {{ hasNotices() ? 'Elegir los que no tienen aviso' : 'Elegir todos' }}
        </label>
        <app-button
          variant="primary"
          size="sm"
          [disabled]="locked() || chosen().length === 0"
          (clicked)="approve(chosen())"
          >Aprobar ({{ chosen().length }})</app-button
        >
      </div>
    }
    <div class="grid grid-cols-1 items-start gap-3 xl:grid-cols-2">
      @for (card of cards(); track card.proposal.key) {
        @let item = card.proposal;
        <article
          class="rounded-2xl border border-border bg-surface"
          data-testid="proposal"
        >
          <div class="flex items-start gap-3 px-3 py-3">
            @if (canApprove() && cards().length > 1) {
              <input
                type="checkbox"
                class="mt-0.5 h-5 w-5 shrink-0 accent-primary"
                [attr.aria-label]="'Elegir ' + item.label"
                [checked]="isSelected(card)"
                [disabled]="!card.ready"
                (change)="toggle(item.key)"
              />
            }
            <span class="min-w-0 flex-1">
              <span class="block text-sm font-semibold text-text-primary">{{
                item.label
              }}</span>
              @if (item.source === 'ai') {
                <app-badge variant="warning" size="xsm">Sugerido por IA</app-badge>
              } @else {
                <span class="block text-xs text-text-secondary">{{ item.reason }}</span>
              }
              @if (item.notice) {
                <span class="mt-1 flex items-start gap-1 text-xs font-semibold text-text-primary" data-testid="notice">
                  <app-icon name="alert-triangle" [size]="14" class="shrink-0 text-warning"></app-icon>
                  {{ item.notice }}
                </span>
              }
            </span>
            <span
              class="whitespace-nowrap text-sm font-bold"
              [class]="card.amount < 0 ? 'text-error' : 'text-success'"
              data-testid="proposal-amount"
              >{{ signed(card.amount) }}</span
            >
          </div>

          @if (card.lines.length + item.supports.length > 0) {
            @if (!comparable(item)) {
              <button
                type="button"
                class="flex min-h-11 w-full items-center gap-2 border-t border-border px-3 text-left text-xs font-semibold text-text-secondary"
                [attr.aria-expanded]="isOpen(item.key)"
                (click)="toggleOpen(item.key)"
              >
                <app-icon
                  [name]="isOpen(item.key) ? 'chevron-up' : 'chevron-down'"
                  [size]="14"
                ></app-icon>
                {{ detailLabel(card) }}
              </button>
            }
            @if (comparable(item) || isOpen(item.key)) {
              <ul class="max-h-72 overflow-y-auto border-t border-border bg-surface-secondary/50">
                @for (row of card.lines; track row.line.id) {
                  <li>
                    <label class="flex min-h-11 items-center gap-3 px-3 py-1.5">
                      @if (card.editable && canApprove()) {
                        <input
                          type="checkbox"
                          class="h-5 w-5 shrink-0 accent-primary"
                          [checked]="row.included"
                          (change)="toggleLine(row.line.id)"
                        />
                      }
                      <span class="min-w-0 flex-1">
                        <span
                          class="block text-sm text-text-primary"
                          [class]="comparable(item) ? 'break-words' : 'truncate'"
                          >{{ row.line.description }}</span
                        >
                        <span class="block text-xs text-text-secondary">{{
                          row.line.transaction_date | date: 'dd/MM/yyyy' : 'UTC'
                        }}</span>
                      </span>
                      <span class="whitespace-nowrap text-sm text-text-primary">{{
                        signed(row.amount)
                      }}</span>
                    </label>
                  </li>
                }
                @if (item.counterpart; as other) {
                  <li class="flex min-h-11 items-center gap-3 px-3 py-1.5" data-testid="counterpart">
                    <span class="min-w-0 flex-1">
                      <span class="block break-words text-sm text-text-primary">{{
                        other.description
                      }}</span>
                      <span class="block text-xs text-text-secondary">
                        {{ other.bank_account_name }} · {{ other.date | date: 'dd/MM/yyyy' : 'UTC' }}
                      </span>
                    </span>
                    <span class="whitespace-nowrap text-sm text-text-primary">{{
                      signed(-item.amount)
                    }}</span>
                  </li>
                }
                @for (expense of item.recorded; track expense.id) {
                  <li class="flex min-h-11 items-center gap-3 px-3 py-1.5" data-testid="recorded">
                    <span class="min-w-0 flex-1">
                      <span class="block break-words text-sm text-text-primary">{{
                        expense.description || expense.label
                      }}</span>
                      <span class="block text-xs text-text-secondary">
                        {{ expense.label }} · {{ expense.date | date: 'dd/MM/yyyy' : 'UTC' }}
                      </span>
                    </span>
                    <span class="whitespace-nowrap text-sm text-text-primary">{{
                      money(expense.amount)
                    }}</span>
                  </li>
                }
                @for (support of item.supports; track support.kind + support.id) {
                  <li class="flex min-h-11 items-center gap-3 px-3 py-1.5">
                    <app-icon name="link" [size]="12" class="shrink-0 text-text-secondary"></app-icon>
                    <span class="min-w-0 flex-1 truncate text-sm text-text-primary">{{
                      support.label
                    }}</span>
                    <span class="whitespace-nowrap text-sm text-text-primary">{{
                      money(support.amount)
                    }}</span>
                  </li>
                }
              </ul>
            }
          }

          <div class="space-y-3 border-t border-border px-3 py-3">
            @if (card.parts.length > 0) {
              @if (canApprove()) {
                <p class="text-xs text-text-secondary">Reparte el valor según el soporte</p>
                @for (part of card.parts; track part.concept) {
                  <div class="space-y-2" data-testid="part">
                    <app-input
                      [label]="part.label"
                      size="sm"
                      [currency]="true"
                      [currencyDecimals]="2"
                      [ngModel]="part.value"
                      (ngModelChange)="setPart(item.key, part.concept, $event)"
                    ></app-input>
                    @if (part.amount > 0) {
                      <app-account-select
                        [ariaLabel]="'Cuenta contable de ' + part.label"
                        placeholder="Elige la cuenta contable"
                        [clearable]="false"
                        [ngModel]="part.account_id"
                        (ngModelChange)="setPartAccount(part.concept, $event)"
                      ></app-account-select>
                    }
                  </div>
                }
                @if (card.withheld_by; as holder) {
                  <div class="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="withheld-by">
                    <app-input
                      label="Quién retuvo"
                      placeholder="Banco o pasarela"
                      size="sm"
                      [required]="true"
                      [maxlength]="255"
                      [ngModel]="holder.name"
                      (ngModelChange)="setWithheldBy(item.key, { name: $event })"
                    ></app-input>
                    <app-input
                      label="NIT"
                      size="sm"
                      [required]="true"
                      [maxlength]="20"
                      [error]="nitError(holder.tax_id)"
                      [ngModel]="holder.tax_id"
                      (ngModelChange)="setWithheldBy(item.key, { tax_id: $event })"
                    ></app-input>
                  </div>
                }
                @if (card.left !== 0) {
                  <p class="text-right text-xs font-semibold text-text-primary" data-testid="left">
                    {{ card.left > 0 ? 'Falta' : 'Sobra' }} {{ money(abs(card.left)) }}
                  </p>
                }
              }
            } @else if (item.account_fixed || !canApprove()) {
              <p class="text-sm text-text-primary" data-testid="fixed-account">
                {{ item.account ? item.account.code + ' ' + item.account.name : 'Sin cuenta contable' }}
              </p>
            } @else {
              <app-account-select
                [ariaLabel]="'Cuenta contable de ' + item.label"
                placeholder="Elige la cuenta contable"
                [clearable]="false"
                [ngModel]="card.account_id"
                (ngModelChange)="setAccount(item.key, $event)"
              ></app-account-select>
            }
            @if (canApprove()) {
              <div class="flex justify-end gap-2">
                <app-button
                  variant="ghost"
                  size="sm"
                  [disabled]="locked()"
                  (clicked)="discard(card)"
                  >Descartar</app-button
                >
                <app-button
                  variant="primary"
                  size="sm"
                  [disabled]="locked() || !card.ready"
                  (clicked)="approve([card])"
                  >Aprobar</app-button
                >
              </div>
            }
          </div>
        </article>
      }
    </div>
    @if (cards().length === 0) {
      <p class="py-12 text-center text-sm text-text-secondary">
        Sin ajustes por aprobar
      </p>
    }

    @if (overview().applied.length > 0) {
      <section class="mt-3 rounded-2xl border border-border bg-surface">
        <h2 class="border-b border-border px-3 py-3 text-sm font-bold text-text-primary">
          Aprobados ({{ overview().applied.length }})
        </h2>
        @for (item of overview().applied; track item.id) {
          <div
            class="flex items-center justify-between gap-3 border-b border-border px-3 py-2 last:border-b-0"
            data-testid="applied"
          >
            <span class="min-w-0">
              <span class="block text-sm text-text-primary">
                {{ item.label }}
                @if (item.voided) {
                  <app-badge variant="neutral" size="xsm">Anulado</app-badge>
                }
              </span>
              <span class="block text-xs text-text-secondary">
                @if (item.entry_number) { {{ item.entry_number }} · }
                @if (item.parts.length === 1 && item.parts[0].account; as account) { {{ account.code }} {{ account.name }} · }
                {{ item.approved_by || 'Usuario' }},
                {{ item.approved_at | date: 'dd/MM/yyyy' }}
              </span>
              @if (item.parts.length > 1) {
                @for (part of item.parts; track $index) {
                  <span class="block text-xs text-text-secondary" data-testid="applied-part">
                    {{ part.label }} {{ signed(part.amount) }}
                    @if (part.account) { · {{ part.account.code }} {{ part.account.name }} }
                  </span>
                }
              }
            </span>
            <span
              class="whitespace-nowrap text-sm font-bold"
              [class]="item.voided ? 'text-text-secondary line-through' : 'text-text-primary'"
              >{{ signed(item.amount) }}</span
            >
          </div>
        }
      </section>
    }
  `,
})
export class ReconciliationAdjustmentsComponent {
  private readonly dialog = inject(DialogService);
  private readonly currency = inject(CurrencyFormatService);

  readonly overview = input.required<ReconciliationAdjustments>();
  readonly lines = input.required<ReconciliationReviewLine[]>();
  /** Tiene permiso de aprobar y la conciliación sigue abierta. */
  readonly canApprove = input(false);
  /** Sigue abierta, pero esta persona no puede aprobar. */
  readonly needsApprover = input(false);
  readonly busy = input(false);
  readonly approved = output<AdjustmentApproval[]>();
  readonly discarded = output<AdjustmentChoice>();

  private readonly accounts = signal<Readonly<Record<string, number | null>>>({});
  /** Valor de cada parte, por `propuesta|concepto`. */
  private readonly partValues = signal<Readonly<Record<string, MoneyValue>>>({});
  /** La cuenta de cada parte se elige una vez y sirve para todos los abonos. */
  private readonly partAccounts = signal<Readonly<Record<string, number | null>>>({});
  /** Quién retuvo, por propuesta. */
  private readonly holders = signal<Readonly<Record<string, WithheldBy>>>({});
  /** Lo último escrito se ofrece en los demás abonos. */
  private readonly lastHolder = signal<WithheldBy>({ tax_id: '', name: '' });
  /** Propuesta en la que se escribió. */
  private lastHolderKey: string | null = null;
  private readonly excluded = signal<ReadonlySet<number>>(new Set());
  private readonly selected = signal<ReadonlySet<string>>(new Set());
  private readonly opened = signal<ReadonlySet<string>>(new Set());
  /** Hay una confirmación en pantalla: otro toque no abre una segunda. */
  private readonly asking = signal(false);
  readonly locked = computed(() => this.busy() || this.asking());

  readonly cards = computed<ProposalCard[]>(() => {
    const by_id = new Map(this.lines().map((line) => [line.id, line]));
    const excluded = this.excluded();
    return this.overview().proposals.map((proposal) => {
      const editable =
        proposal.supports.length === 0 &&
        // El único que queda sigue por fuera si la persona ya lo había quitado.
        (proposal.bank_transaction_ids.length > 1 ||
          proposal.bank_transaction_ids.some((id) => excluded.has(id)));
      const lines = proposal.bank_transaction_ids.flatMap((id) => {
        const line = by_id.get(id);
        if (!line) return [];
        const value = Number(line.amount);
        return {
          line,
          amount: line.type === 'credit' ? value : -value,
          included: !editable || !excluded.has(id),
        };
      });
      const removed = lines
        .filter((row) => !row.included)
        .reduce((total, row) => total + cents(row.amount), 0);
      const amount = (cents(proposal.amount) - removed) / 100;
      const account_id = proposal.account_fixed
        ? (proposal.account?.id ?? null)
        : (this.accounts()[proposal.key] ?? proposal.account?.id ?? null);
      const parts = (proposal.parts ?? []).map((part) => {
        const value = this.partValues()[`${proposal.key}|${part.concept}`] ?? null;
        return {
          concept: part.concept,
          label: part.label,
          value,
          amount: Math.max(0, cents(parseMoneyField(value) ?? 0) / 100),
          account_id:
            this.partAccounts()[part.concept] ?? part.account?.id ?? null,
        };
      });
      const left = proposal.parts
        ? (Math.abs(cents(amount)) -
            parts.reduce((total, part) => total + cents(part.amount), 0)) /
          100
        : 0;
      const withheld_by = parts.some(
        (part) => part.amount > 0 && part.concept.startsWith('withholding_'),
      )
        ? (this.holders()[proposal.key] ?? this.lastHolder())
        : null;
      return {
        proposal,
        lines,
        editable,
        amount,
        account_id,
        parts,
        left,
        withheld_by,
        ready:
          (proposal.parts
            ? left === 0 &&
              parts.every((part) => part.amount === 0 || part.account_id !== null) &&
              (!withheld_by || isHolder(withheld_by))
            : account_id !== null) &&
          amount !== 0 &&
          (lines.length === 0 || lines.some((row) => row.included)),
      };
    });
  });
  readonly selectable = computed(() => this.cards().filter((card) => card.ready));
  /** Lo que tiene aviso pide revisarse: no se elige en bloque. */
  readonly bulk = computed(() =>
    this.selectable().filter((card) => !card.proposal.notice),
  );
  readonly hasNotices = computed(() =>
    this.cards().some((card) => !!card.proposal.notice),
  );
  readonly chosen = computed(() =>
    this.selectable().filter((card) => this.selected().has(card.proposal.key)),
  );
  readonly allSelected = computed(
    () =>
      this.bulk().length > 0 &&
      this.bulk().every((card) => this.isSelected(card)),
  );

  isSelected(card: ProposalCard): boolean {
    return card.ready && this.selected().has(card.proposal.key);
  }

  /** Con los dos lados a la vista: la persona los compara antes de aprobar. */
  comparable(item: AdjustmentProposal): boolean {
    return !!item.counterpart || !!item.recorded?.length;
  }

  isOpen(key: string): boolean {
    return this.opened().has(key);
  }

  toggle(key: string): void {
    this.keepOffered(key);
    this.selected.update((current) => this.flip(current, key));
  }

  toggleAll(): void {
    this.keepOffered();
    this.selected.set(
      this.allSelected()
        ? new Set()
        : new Set([
            ...this.selected(),
            ...this.bulk().map((card) => card.proposal.key),
          ]),
    );
  }

  toggleOpen(key: string): void {
    this.opened.update((current) => this.flip(current, key));
  }

  toggleLine(id: number): void {
    this.excluded.update((current) => this.flip(current, id));
  }

  setAccount(key: string, account_id: number | null): void {
    this.accounts.update((current) => ({ ...current, [key]: account_id }));
  }

  setPart(key: string, concept: string, value: MoneyValue): void {
    this.partValues.update((current) => ({
      ...current,
      [`${key}|${concept}`]: value,
    }));
    this.keepOffered(key);
  }

  setPartAccount(concept: string, account_id: number | null): void {
    this.partAccounts.update((current) => ({ ...current, [concept]: account_id }));
  }

  setWithheldBy(key: string, change: Partial<WithheldBy>): void {
    // Lo que se escriba en este abono no cambia lo que ya muestran los demás.
    if (this.lastHolderKey !== key) this.keepOffered();
    this.lastHolderKey = key;
    const next = {
      ...(this.holders()[key] ?? this.lastHolder()),
      ...change,
    };
    this.holders.update((current) => ({ ...current, [key]: next }));
    this.lastHolder.set(next);
  }

  /** El que se ofreció completo queda como propio del abono que lo muestra. */
  private keepOffered(key?: string): void {
    const offered = this.lastHolder();
    if (!isHolder(offered)) return;
    const keys = this.cards()
      .filter((card) => card.withheld_by && (key ?? card.proposal.key) === card.proposal.key)
      .map((card) => card.proposal.key);
    this.holders.update((current) => ({
      ...Object.fromEntries(keys.map((item) => [item, offered])),
      ...current,
    }));
  }

  /** Solo cuando ya hay un número completo: no regaña mientras se escribe. */
  nitError(tax_id: string): string | undefined {
    return tax_id.replace(/\D/g, '').length >= 9 && !isNit(tax_id)
      ? 'Revisa el NIT: son 9 dígitos y, si quieres, el de verificación después del guion'
      : undefined;
  }

  abs(value: number): number {
    return Math.abs(value);
  }

  detailLabel(card: ProposalCard): string {
    const count = card.lines.length;
    const included = card.lines.filter((row) => row.included).length;
    const movements = `${count} ${count === 1 ? 'movimiento' : 'movimientos'}`;
    return included === count ? movements : `${included} de ${movements}`;
  }

  async approve(cards: ProposalCard[]): Promise<void> {
    if (this.locked() || !this.canApprove() || cards.length === 0) return;
    const items = cards.flatMap((card) => this.approval(card));
    if (items.length === 0) return;
    // Lo que entra y lo que sale, aparte: un neto escondería los dos.
    const sums = [1, -1].flatMap((sign) => {
      const sum = cards
        .filter((card) => Math.sign(card.amount) === sign)
        .reduce((total, card) => total + cents(card.amount), 0);
      return sum === 0 ? [] : this.signed(sum / 100);
    });
    const confirmed = await this.confirm(
      cards.length === 1 ? 'Aprobar ajuste' : `Aprobar ${cards.length} ajustes`,
      cards.length === 1
        ? `Se contabiliza ${cards[0].proposal.label} por ${sums[0]}.`
        : `Se contabilizan ${cards.length} ajustes. Suman ${sums.join(' y ')}.`,
      'Aprobar',
    );
    if (confirmed) this.approved.emit(items);
  }

  async discard(card: ProposalCard): Promise<void> {
    if (this.locked() || !this.canApprove()) return;
    const confirmed = await this.confirm(
      'Descartar ajuste',
      `No se volverá a sugerir ${card.proposal.label} para estos movimientos.`,
      'Descartar',
    );
    if (!confirmed) return;
    const choice = this.choice(card);
    // Con todo por fuera, se descarta la propuesta completa.
    this.discarded.emit(
      choice.bank_transaction_ids.length > 0
        ? choice
        : { ...choice, bank_transaction_ids: card.proposal.bank_transaction_ids },
    );
  }

  signed(value: number): string {
    return (value < 0 ? '-' : '+') + this.money(Math.abs(value));
  }

  money(value: number): string {
    return this.currency.format(value, Number.isInteger(value) ? 0 : 2);
  }

  private approval(card: ProposalCard): AdjustmentApproval[] {
    if (!card.ready) return [];
    const base = { ...this.choice(card), amount: card.amount };
    if (card.parts.length === 0) {
      return card.account_id === null
        ? []
        : [{ ...base, account_id: card.account_id }];
    }
    return [
      {
        ...base,
        parts: card.parts.flatMap(({ concept, account_id, amount }) =>
          amount > 0 && account_id !== null
            ? { concept, account_id, amount }
            : [],
        ),
        ...(card.withheld_by && { withheld_by: card.withheld_by }),
      },
    ];
  }

  private choice(card: ProposalCard): AdjustmentChoice {
    return {
      key: card.proposal.key,
      bank_transaction_ids: card.editable
        ? card.lines.filter((row) => row.included).map((row) => row.line.id)
        : card.proposal.bank_transaction_ids,
    };
  }

  private async confirm(
    title: string,
    message: string,
    confirmText: string,
  ): Promise<boolean> {
    this.asking.set(true);
    try {
      return !!(await this.dialog.confirm({
        title,
        message,
        confirmText,
        cancelText: 'Cancelar',
      }));
    } finally {
      this.asking.set(false);
    }
  }

  private flip<T>(current: ReadonlySet<T>, value: T): ReadonlySet<T> {
    const next = new Set(current);
    if (!next.delete(value)) next.add(value);
    return next;
  }
}
