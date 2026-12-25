import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { NgClass } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { SelectorComponent } from '../../../../../../shared/components/selector/selector.component';
import {
  CurrencyFormatService,
  CurrencyPipe,
} from '../../../../../../shared/pipes/currency';
import type { RefundOrderEffect } from '../../interfaces/order.interface';
import type { MoneyRefundForm } from './money-refund-form';

/**
 * QUI-1397 — cuánto dinero, por dónde sale y qué pasa con el pedido. Lo usan «Devolver
 * solo dinero» y «Una parte» de una devolución (QUI-1402).
 */
@Component({
  selector: 'app-money-refund-fields',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgClass, FormsModule, IconComponent, InputComponent, SelectorComponent, CurrencyPipe],
  host: { class: 'block space-y-4 min-w-0' },
  template: `
    @let f = form();
    @if (f.paymentOptions().length > 1) {
      <app-selector
        label="Pago que devuelves"
        [options]="f.paymentOptions()"
        [disabled]="disabled()"
        [ngModel]="f.paymentId()"
        (ngModelChange)="f.selectPayment($event)"
      ></app-selector>
    }

    <app-input
      label="Valor a devolver"
      [currency]="true"
      [required]="true"
      [disabled]="disabled()"
      [prefixIcon]="true"
      [ngModel]="f.amount()"
      (inputChange)="f.onAmountChange($event)"
      [error]="f.amountError() ?? ''"
      [helperText]="'Máximo: ' + format(f.payment()?.available ?? 0)"
    >
      <span slot="prefix-icon" class="text-sm font-semibold text-text-secondary">$</span>
    </app-input>

    <div role="group" aria-labelledby="money-refund-method">
      <p id="money-refund-method" class="text-xs font-semibold text-text-secondary mb-2">
        ¿Cómo lo devuelves?
      </p>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        @for (row of f.payment()?.methods ?? []; track row.value) {
          <button
            type="button"
            [attr.aria-pressed]="f.method() === row.value"
            [attr.data-testid]="'money-refund-method-' + row.value"
            [disabled]="!row.available || disabled()"
            (click)="f.method.set(row.value)"
            class="w-full min-h-11 px-3 py-2 flex items-center gap-2.5 rounded-xl border text-left transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            [ngClass]="
              f.method() === row.value
                ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                : 'border-border bg-surface text-text-primary enabled:hover:border-text-secondary enabled:hover:bg-text-secondary/10'
            "
          >
            <app-icon [name]="row.icon" [size]="16" class="flex-shrink-0" />
            <span class="flex-1 min-w-0">
              <span class="block text-sm font-semibold break-words">{{ row.label }}</span>
              @if (!row.available && row.reason_unavailable) {
                <span class="block text-xs text-text-secondary mt-0.5 break-words">{{
                  row.reason_unavailable
                }}</span>
              }
            </span>
            @if (f.method() === row.value) {
              <app-icon name="check" [size]="16" class="flex-shrink-0" />
            }
          </button>
        }
      </div>
      @if (f.wholeOnlyWarning()) {
        <p role="alert" class="mt-2 text-xs text-error">
          Wompi solo devuelve el pago completo: {{ f.payment()!.available | currency }}. Para
          devolver una parte, elige otro método.
        </p>
      }
    </div>

    <div role="radiogroup" aria-labelledby="money-refund-effect" [attr.aria-busy]="f.isPreviewing()">
      <p id="money-refund-effect" class="text-xs font-semibold text-text-secondary mb-2">
        ¿Qué pasa con el pedido?
      </p>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        @for (option of effects; track option.value) {
          <button
            type="button"
            role="radio"
            [attr.aria-checked]="f.orderEffect() === option.value"
            [attr.data-testid]="'money-refund-effect-' + option.value"
            [disabled]="disabled() || f.blockedEffect(option.value) !== null"
            (click)="f.orderEffect.set(option.value)"
            class="w-full p-3 rounded-xl border text-left space-y-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            [ngClass]="
              f.orderEffect() === option.value
                ? 'border-primary/25 bg-primary/10'
                : 'border-border bg-surface enabled:hover:border-text-secondary enabled:hover:bg-text-secondary/5'
            "
          >
            <span class="flex items-start gap-2.5">
              <span
                class="mt-0.5 w-4 h-4 rounded-full border-2 flex items-center justify-center flex-shrink-0"
                [ngClass]="f.orderEffect() === option.value ? 'border-primary' : 'border-border'"
                aria-hidden="true"
              >
                @if (f.orderEffect() === option.value) {
                  <span class="w-2 h-2 rounded-full bg-primary"></span>
                }
              </span>
              <span class="text-sm font-semibold text-text-primary min-w-0">{{ option.label }}</span>
            </span>
            @if (f.blockedEffect(option.value); as reason) {
              <span class="block text-xs text-text-secondary">{{ reason }}</span>
            } @else {
              @for (row of f.moneyRows(option.value); track row.label) {
                <span class="flex justify-between gap-3 text-xs text-text-secondary">
                  <span>{{ row.label }}</span>
                  <span
                    class="tabular-nums whitespace-nowrap text-text-primary"
                    [ngClass]="row.strong ? 'font-bold' : 'font-semibold'"
                    >{{ row.value | currency }}</span
                  >
                </span>
              }
              @if (option.value === 'discount' && f.preview()?.discount_closes_order) {
                <span class="block text-xs text-text-secondary">El pedido se cierra como reembolsado.</span>
              }
            }
          </button>
        }
      </div>
      @if (f.previewError()) {
        <p role="alert" class="mt-2 text-xs text-error">{{ f.previewError() }}</p>
      }
    </div>
  `,
})
export class MoneyRefundFieldsComponent {
  readonly form = input.required<MoneyRefundForm>();
  readonly disabled = input(false);
  private readonly currency = inject(CurrencyFormatService);

  readonly effects: readonly { value: RefundOrderEffect; label: string }[] = [
    { value: 'owed', label: 'El cliente lo sigue debiendo' },
    { value: 'discount', label: 'Dejarlo como descuento' },
  ];

  format(value: number): string {
    return this.currency.format(value);
  }
}
