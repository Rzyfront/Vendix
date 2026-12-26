import { Component, computed, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { InputComponent } from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import {
  BankAccount,
  StatementPreview,
} from '../../interfaces/accounting.interface';
import { parseMoneyField } from './money-field.util';

const cents = (value: number) => Math.round(value * 100);

/** Lo que falta para que los saldos cuadren; `null` si falta escribir alguno. */
export function statementGap(
  preview: StatementPreview,
  opening: number | string | null,
  closing: number | string | null,
): number | null {
  const start = parseMoneyField(opening);
  const end = parseMoneyField(closing);
  if (start === null || end === null) return null;
  const { credits, debits } = preview.statement;
  return (cents(start) + cents(credits) - cents(debits) - cents(end)) / 100;
}

/**
 * QUI-1330 — lo leído del extracto, para que la persona lo confirme antes de
 * cargarlo. No decide nada: el servidor vuelve a comprobarlo al cargar.
 */
@Component({
  selector: 'vendix-statement-review-step',
  standalone: true,
  imports: [FormsModule, InputComponent, CurrencyPipe],
  template: `
    @let data = preview();
    @let read = data.statement;
    <div class="space-y-4">
      <dl class="grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-3 text-sm">
        <div>
          <dt class="text-xs text-text-secondary">Banco</dt>
          <dd class="text-text-primary">
            {{ read.bank?.name || account()?.bank_name }}
          </dd>
        </div>
        <div>
          <dt class="text-xs text-text-secondary">Cuenta</dt>
          <dd class="text-text-primary">{{ accountLabel() }}</dd>
        </div>
        <div>
          <dt class="text-xs text-text-secondary">Periodo</dt>
          <dd class="text-text-primary">
            {{ day(read.period_start) }} – {{ day(read.period_end) }}
          </dd>
        </div>
        <div>
          <dt class="text-xs text-text-secondary">Movimientos</dt>
          <dd class="text-text-primary">
            {{ data.total_parsed }}
            @if (data.duplicates_found) {
              <span class="text-text-secondary">
                ({{ data.duplicates_found }} ya cargados)
              </span>
            }
          </dd>
        </div>
      </dl>

      @if (wrongAccount(); as message) {
        <p
          role="alert"
          class="rounded-xl border border-error/25 bg-error/10 px-3 py-2 text-sm text-error"
        >
          {{ message }}
        </p>
      } @else {
        @if (read.other_bank) {
          <p
            role="status"
            class="rounded-xl border border-warning/40 bg-warning-light px-3 py-2 text-sm text-text-primary"
          >
            El archivo nombra a {{ read.other_bank }}. Confirma que el extracto
            es de {{ account()?.name }}.
          </p>
        }
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <app-input
            label="Saldo inicial del extracto"
            [currency]="true"
            [currencyDecimals]="2"
            [allowNegative]="true"
            [required]="true"
            [disabled]="!!read.balances_locked?.opening"
            [(ngModel)]="opening"
          ></app-input>
          <app-input
            label="Saldo final del extracto"
            [currency]="true"
            [currencyDecimals]="2"
            [allowNegative]="true"
            [required]="true"
            [disabled]="!!read.balances_locked?.closing"
            [(ngModel)]="closing"
          ></app-input>
        </div>
        <p class="text-sm text-text-secondary">
          Entradas {{ read.credits | currency: decimals(read.credits) }} ·
          Salidas {{ read.debits | currency: decimals(read.debits) }}
        </p>
        @if (gap(); as difference) {
          <p
            role="alert"
            class="rounded-xl border border-error/25 bg-error/10 px-3 py-2 text-sm text-error"
          >
            No cuadra por
            {{ abs(difference) | currency: decimals(difference) }}.
            @if (read.break_at) {
              Revisa desde el {{ day(read.break_at) }}.
            }
            @if (read.balances_locked?.opening || read.balances_locked?.closing) {
              Hay líneas sin leer: corrige el archivo y súbelo otra vez.
            }
          </p>
        }
        @if (read.similar) {
          <label class="flex items-start gap-3 text-sm text-text-primary">
            <input
              type="checkbox"
              class="mt-0.5 h-5 w-5 shrink-0 accent-primary"
              [checked]="includeSimilar()"
              (change)="includeSimilar.set($any($event.target).checked)"
            />
            <span>
              {{ read.similar }}
              {{
                read.similar === 1
                  ? 'movimiento se parece a otro ya cargado. Es distinto: cargarlo también.'
                  : 'movimientos se parecen a otros ya cargados. Son distintos: cargarlos también.'
              }}
            </span>
          </label>
        }
      }

      @if (data.errors.length) {
        <div
          class="rounded-xl border border-warning/40 bg-warning-light px-3 py-2 text-sm text-text-primary"
        >
          <p class="font-medium">No se leyeron estas líneas:</p>
          <ul class="mt-1 max-h-32 overflow-y-auto list-disc list-inside">
            @for (line of data.errors; track $index) {
              <li>{{ line }}</li>
            }
          </ul>
        </div>
      }

      @if (read.read_method === 'ai' || (read.bank && !read.bank.tested)) {
        <p class="text-sm text-text-primary">
          {{
            read.read_method === 'ai'
              ? 'Lo leyó la IA. Compara los movimientos con tu extracto.'
              : 'Aún no hemos probado extractos de este banco. Compara los movimientos.'
          }}
        </p>
      }

      <ul
        class="max-h-60 overflow-y-auto rounded-xl border border-border divide-y divide-border"
        aria-label="Movimientos leídos"
        tabindex="0"
      >
        @for (tx of data.transactions; track $index) {
          <li class="flex items-center gap-3 px-3 py-2 text-sm">
            <span class="shrink-0 text-xs text-text-secondary">
              {{ day(tx.date) }}
            </span>
            <span class="flex-1 min-w-0 truncate text-text-primary">
              {{ tx.description }}
            </span>
            <span
              class="shrink-0 font-semibold"
              [class]="tx.type === 'credit' ? 'text-success' : 'text-error'"
            >
              {{ tx.type === 'credit' ? '+' : '-'
              }}{{ tx.amount | currency: decimals(tx.amount) }}
            </span>
          </li>
        }
      </ul>
    </div>
  `,
})
export class StatementReviewStepComponent {
  readonly preview = input.required<StatementPreview>();
  readonly account = input<BankAccount | null>(null);
  readonly opening = model<number | string | null>(null);
  readonly closing = model<number | string | null>(null);
  readonly includeSimilar = model(false);

  readonly gap = computed(() =>
    statementGap(this.preview(), this.opening(), this.closing()),
  );

  readonly accountLabel = computed(() => {
    const { statement, account_number } = this.preview();
    return statement.account_check === 'unknown' || !account_number
      ? `${this.account()?.name ?? ''} (no vimos el número en el archivo)`
      : `Termina en ${account_number.slice(-4)}`;
  });

  readonly wrongAccount = computed(() => {
    const { problem, bank } = this.preview().statement;
    if (problem === 'account_mismatch') {
      return 'El extracto es de otra cuenta. Elige la cuenta correcta.';
    }
    if (problem === 'bank_mismatch') {
      return `El extracto es de ${bank?.name}. Elige la cuenta correcta.`;
    }
    return null;
  });

  day(value: string): string {
    return formatDateOnlyUTC(value);
  }

  abs(value: number): number {
    return Math.abs(value);
  }

  decimals(value: number): number {
    return Number.isInteger(value) ? 0 : 2;
  }
}
