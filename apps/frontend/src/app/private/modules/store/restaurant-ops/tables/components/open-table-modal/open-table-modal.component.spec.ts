import {
  Component,
  input,
  output,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { PosCustomerSelectorComponent } from '../../../../pos/components/pos-customer-selector/pos-customer-selector.component';
import type { PosCustomer } from '../../../../pos/models/customer.model';
import type { OpenTableSessionDto, Table } from '../../interfaces';
import { OpenTableModalComponent } from './open-table-modal.component';

/** Stub del buscador del POS: aquí solo importa que se monte y lo que emite. */
@Component({
  selector: 'app-pos-customer-selector',
  standalone: true,
  template: `<button type="button" class="stub-pick" (click)="pick()">Elegir</button>`,
})
class CustomerSelectorStubComponent {
  readonly selectedCustomer = input<PosCustomer | null>(null);
  readonly allowAnonymous = input(false);
  readonly initialView = input<'overview' | 'search'>('overview');
  readonly customerSelected = output<PosCustomer>();
  readonly customerCleared = output<void>();

  pick(): void {
    this.customerSelected.emit({ id: 12, first_name: 'Luisa', last_name: 'Pérez' } as PosCustomer);
  }
}

const table: Table = {
  id: 7,
  store_id: 1,
  name: 'Mesa 7',
  zone: 'Terraza',
  capacity: 4,
  status: 'available',
  pos_x: null,
  pos_y: null,
  created_at: '2026-12-19T00:00:00.000Z',
  updated_at: '2026-12-19T00:00:00.000Z',
};

describe('OpenTableModalComponent — cliente en tres opciones (QUI-1316)', () => {
  let fixture: ComponentFixture<OpenTableModalComponent>;
  let posSettings: ReturnType<typeof signal<Record<string, boolean>>>;
  let emitted: OpenTableSessionDto[];

  const host = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const card = (mode: string): HTMLButtonElement =>
    host().querySelector(`.mode-card[data-mode="${mode}"]`) as HTMLButtonElement;
  const footerOpenButton = (): HTMLButtonElement =>
    Array.from(host().querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Abrir mesa',
    ) as HTMLButtonElement;

  async function render(settings: Record<string, boolean>): Promise<void> {
    posSettings.set(settings);
    fixture = TestBed.createComponent(OpenTableModalComponent);
    fixture.componentRef.setInput('table', table);
    fixture.componentRef.setInput('isOpen', true);
    emitted = [];
    fixture.componentInstance.open.subscribe((dto) => emitted.push(dto));
    fixture.detectChanges();
    await fixture.whenStable();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(async () => {
    posSettings = signal<Record<string, boolean>>({});
    await TestBed.configureTestingModule({
      imports: [OpenTableModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        // app-input lo inyecta solo para el modo moneda, que aquí no se usa.
        { provide: CurrencyFormatService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { pos: posSettings } },
      ],
    })
      .overrideComponent(OpenTableModalComponent, {
        remove: { imports: [PosCustomerSelectorComponent] },
        add: { imports: [CustomerSelectorStubComponent] },
      })
      .compileComponents();
  });

  afterEach(() => fixture?.destroy());

  it('shows the three options at the same time', async () => {
    await render({ allow_anonymous_sales: true });

    const cards = host().querySelectorAll('[role="radiogroup"] .mode-card');
    expect(Array.from(cards).map((c) => c.querySelector('.mode-name')?.textContent?.trim()))
      .toEqual(['Consumidor final', 'Buscar cliente', 'Alias']);
    expect(Array.from(cards).every((c) => c.getAttribute('role') === 'radio')).toBeTrue();
  });

  it('opens as consumidor final in one click when the store allows anonymous sales', async () => {
    await render({ allow_anonymous_sales: true });

    card('anonymous').click();
    await settle();

    expect(emitted).toEqual([{ table_id: 7 }]);
  });

  it('disables consumidor final with the reason when the store does not allow anonymous sales', async () => {
    await render({ allow_anonymous_sales: false });

    const anonymous = card('anonymous');
    expect(anonymous.disabled).toBeTrue();
    const reasonId = anonymous.getAttribute('aria-describedby')!;
    expect(host().querySelector(`#${reasonId}`)?.textContent)
      .toContain('tu tienda no permite ventas anónimas');

    anonymous.click();
    await settle();
    expect(emitted).toEqual([]);
  });

  it('keeps the search/create flow: picking a customer opens with customer_id', async () => {
    await render({ allow_anonymous_sales: false });

    card('customer').click();
    await settle();
    expect(footerOpenButton().disabled).toBeTrue();

    (host().querySelector('.stub-pick') as HTMLButtonElement).click();
    await settle();
    footerOpenButton().click();
    await settle();

    expect(emitted).toEqual([{ table_id: 7, customer_id: 12 }]);
    expect(emitted[0].customer_alias).toBeUndefined();
  });

  it('opens with a trimmed alias on Enter, without creating a customer', async () => {
    await render({ allow_anonymous_sales: true });

    card('alias').click();
    await settle();
    const aliasInput = host().querySelector('.mode-panel input') as HTMLInputElement;
    expect(aliasInput.getAttribute('maxlength')).toBe('40');

    aliasInput.value = '  Señora de rojo ';
    aliasInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    aliasInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();

    expect(emitted).toEqual([{ table_id: 7, customer_alias: 'Señora de rojo' }]);
  });

  it('does not open with a blank alias', async () => {
    await render({ allow_anonymous_sales: true });

    card('alias').click();
    await settle();
    const aliasInput = host().querySelector('.mode-panel input') as HTMLInputElement;
    aliasInput.value = '   ';
    aliasInput.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    aliasInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();

    expect(footerOpenButton().disabled).toBeTrue();
    expect(emitted).toEqual([]);
  });

  it('follows the backend rule when the store requires a customer: alias blocked unless alias sales are on', async () => {
    await render({ allow_anonymous_sales: false, allow_alias_sales: false });
    expect(card('alias').disabled).toBeTrue();
    expect(host().querySelector('#open-table-reason-alias')?.textContent)
      .toContain('Venta con nombre o referencia');
    fixture.destroy();

    await render({ allow_anonymous_sales: false, allow_alias_sales: true });
    expect(card('alias').disabled).toBeFalse();
    expect(card('anonymous').disabled).toBeTrue();
  });

  it('forwards the guest count with the chosen option', async () => {
    await render({ allow_anonymous_sales: true });

    fixture.componentInstance.form.controls.guest_count.setValue('3');
    card('anonymous').click();
    await settle();

    expect(emitted).toEqual([{ table_id: 7, guest_count: 3 }]);
  });
});
