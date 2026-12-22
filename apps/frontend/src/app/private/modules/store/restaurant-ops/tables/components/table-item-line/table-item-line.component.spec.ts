import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { TableItemLineComponent } from './table-item-line.component';

describe('TableItemLineComponent (QUI-1346)', () => {
  let fixture: ComponentFixture<TableItemLineComponent>;
  const host = () => fixture.nativeElement as HTMLElement;
  const text = () => (host().textContent ?? '').replace(/\s+/g, ' ');

  const render = (inputs: Record<string, unknown>) => {
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [TableItemLineComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` } },
      ],
    });
    fixture = TestBed.createComponent(TableItemLineComponent);
  });

  it('muestra promoción, para llevar, nota y el motivo de un cancelado', () => {
    render({
      line: {
        lead: '2×', name: 'Pizza', variant: 'Grande', addons: ['Queso', 'Ajo'], note: 'Sin cebolla', takeaway: true,
        promotion: '2x1', total: 21000, listTotal: 30000, savings: 9000,
        status: { label: 'Cancelado', variant: 'error', icon: 'ban' }, cancelled: { reason: 'Se cayó', suffix: 'merma' },
      },
    });
    for (const part of ['2×', 'Pizza', 'Grande', '+ Queso', '+ Ajo', 'Sin cebolla', 'Para llevar', '2x1', '$21000', '$30000', '$-9000', 'Cancelado · merma', 'Motivo: Se cayó']) {
      expect(text()).toContain(part);
    }
  });

  it('el tiempo de un plato demorado se destaca y se anuncia', () => {
    const status = { label: 'En preparación', variant: 'warning', icon: 'chef-hat', ticketNumber: 12, elapsed: '28 min' };
    render({ line: { lead: '1×', name: 'Sopa', status } });
    expect(host().querySelector('.is-late')).toBeNull();
    render({ line: { lead: '1×', name: 'Sopa', status: { ...status, late: true } } });
    expect(host().querySelector('.is-late')?.textContent).toContain('Se demora');
  });

  it('el nombre conserva ancho para leerse en columnas de computador', () => {
    render({
      line: { lead: '2×', name: 'Hamburguesa doble con queso', total: 24000, status: { label: 'En preparación', variant: 'warning', icon: 'chef-hat', ticketNumber: 12, elapsed: '28 min' } },
      noteEditable: true, action: { label: 'Enviar', labelRest: 'a cocina', icon: 'flame', tone: 'warning' }, remove: { ariaLabel: 'Eliminar' },
    });
    for (const rem of [34, 44, 46, 50, 55, 56, 70]) {
      host().style.width = `${rem}rem`;
      expect(host().querySelector<HTMLElement>('.line__main')!.offsetWidth).withContext(`${rem}rem`).toBeGreaterThanOrEqual(200);
    }
  });

  it('acción, nota y eliminar avisan cada una por su lado; con motivo no se puede eliminar', () => {
    const seen: string[] = [];
    const line = fixture.componentInstance;
    line.actionClicked.subscribe(() => seen.push('action'));
    line.noteClicked.subscribe(() => seen.push('note'));
    line.removeClicked.subscribe(() => seen.push('remove'));
    render({
      line: { lead: '1×', name: 'Sopa' }, noteEditable: true,
      action: { label: 'Entregar', icon: 'check', tone: 'strong' }, remove: { ariaLabel: 'Eliminar Sopa' },
    });
    const click = () => host().querySelectorAll('button').forEach((b) => b.click());
    click();
    expect(seen).toEqual(['action', 'note', 'remove']);

    render({ action: { label: 'Entregar', icon: 'check', tone: 'strong', loading: true }, remove: { ariaLabel: 'Eliminar Sopa', disabledReason: 'Ya se entregó' } });
    click();
    expect(seen).toEqual(['action', 'note', 'remove', 'note']);
    expect(host().querySelector('.line__icon--remove')?.getAttribute('title')).toBe('Ya se entregó');
  });
});
