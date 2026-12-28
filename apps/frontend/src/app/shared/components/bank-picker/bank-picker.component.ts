import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  COLOMBIAN_BANKS,
  ColombianBank,
  OTHER_BANK_CODE,
  findColombianBank,
  needsBankChoice,
} from '@colombian-banks';
import { InputComponent } from '../input/input.component';
import { SelectorComponent, SelectorOption, SelectorSize } from '../selector/selector.component';

/** Lo que se guarda en la cuenta al elegir el banco. */
export interface BankChoice {
  bank_name: string;
  bank_code: string | null;
}

/** Los más usados van primero; el resto sigue el orden de la lista única. */
const FIRST = ['bancolombia', 'nequi', 'daviplata', 'davivienda', 'bbva', 'banco_bogota', 'nu'];

/** Distintivo con el color y las iniciales del banco. */
function bankBadge({ name, color }: ColombianBank): string {
  const initials = name.replace(/^Banco (de )?/, '').slice(0, 2);
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16));
  const ink = r * 0.299 + g * 0.587 + b * 0.114 > 160 ? '#1f2937' : '#ffffff';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><rect width="56" height="56" fill="${color}"/>` +
    `<text x="28" y="36" text-anchor="middle" font-family="sans-serif" font-size="24" font-weight="700" fill="${ink}">${initials}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const BANK_OPTIONS: SelectorOption[] = [
  ...FIRST.flatMap((code) => COLOMBIAN_BANKS.filter((bank) => bank.code === code)),
  ...COLOMBIAN_BANKS.filter((bank) => !FIRST.includes(bank.code)),
].map((bank) => ({ value: bank.code, label: bank.name, imageUrl: bankBadge(bank) }));

/**
 * QUI-1461 — el banco de una cuenta se elige de la lista única; con «Otro» se
 * escribe. Un banco que no se reconoce no se cambia solo: invita a elegirlo.
 */
@Component({
  selector: 'app-bank-picker',
  standalone: true,
  imports: [FormsModule, InputComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-selector
      [label]="label()"
      ariaLabel="Banco"
      placeholder="Elige el banco"
      searchPlaceholder="Buscar banco..."
      [searchable]="true"
      [required]="required()"
      [size]="size()"
      [options]="options"
      [value]="selected()"
      (valueChange)="choose($event)"
    />
    @if (unknownName(); as name) {
      <p class="mt-1 break-words text-xs text-warning" data-testid="bank-unknown">
        Hoy dice «{{ name }}». Elige el banco.
      </p>
    }
    @if (holderOffer(); as name) {
      <p class="mt-1 break-words text-xs text-text-secondary" data-testid="bank-holder-offer">
        Antes decía «{{ name }}». ¿Es el titular?
        <button
          type="button"
          class="inline-flex min-h-11 items-center font-semibold text-primary underline"
          (click)="holderChange.emit(name)"
        >
          Pasarlo a Titular
        </button>
      </p>
    }
    @if (selected() === other) {
      <app-input
        class="mt-2 block"
        ariaLabel="Nombre del banco"
        placeholder="Escribe el nombre del banco"
        [size]="size()"
        [maxlength]="100"
        [ngModel]="bankName() ?? ''"
        (ngModelChange)="write($event)"
      />
    }
  `,
})
export class BankPickerComponent {
  readonly bankName = input<string | null | undefined>('');
  readonly bankCode = input<string | null | undefined>(null);
  readonly label = input('');
  readonly required = input(false);
  readonly size = input<SelectorSize>('md');
  /** Lo que decía el banco cuando no se reconocía: muchas veces es el titular. */
  readonly previousName = input<string | null | undefined>(null);
  readonly holder = input<string | null | undefined>('');
  readonly bankChange = output<BankChoice>();
  /** La persona aceptó pasar ese texto a Titular. */
  readonly holderChange = output<string>();

  protected readonly other = OTHER_BANK_CODE;
  protected readonly options: SelectorOption[] = [
    ...BANK_OPTIONS,
    { value: OTHER_BANK_CODE, label: 'Otro', icon: 'landmark' },
  ];

  readonly selected = computed(() =>
    this.bankCode() === OTHER_BANK_CODE ? OTHER_BANK_CODE : (findColombianBank(this.bankName())?.code ?? null),
  );

  readonly unknownName = computed(() => {
    const name = this.bankName()?.trim();
    return name && needsBankChoice({ bank_name: name, bank_code: this.bankCode() }) ? name : null;
  });

  /** Al elegir el banco, el texto anterior se pierde: se ofrece pasarlo a Titular, sin hacerlo solo. */
  readonly holderOffer = computed(() => {
    const name = this.previousName()?.trim();
    return name && name !== this.bankName()?.trim() && name !== this.holder()?.trim() ? name : null;
  });

  choose(code: string | number | null): void {
    const before = this.selected();
    if (code === before) return;
    if (code === OTHER_BANK_CODE) {
      this.bankChange.emit({ bank_name: '', bank_code: OTHER_BANK_CODE });
      return;
    }
    const bank = COLOMBIAN_BANKS.find((item) => item.code === code);
    if (!bank) return;
    // El código escrito a mano era del banco anterior.
    this.bankChange.emit({ bank_name: bank.name, bank_code: before ? null : (this.bankCode() ?? null) });
  }

  write(bank_name: string): void {
    this.bankChange.emit({ bank_name, bank_code: OTHER_BANK_CODE });
  }
}
