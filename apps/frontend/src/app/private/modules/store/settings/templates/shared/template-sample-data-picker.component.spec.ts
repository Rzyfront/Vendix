import { ComponentFixture, TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { CustomerSelectComponent } from '../../../../../../shared/components/customer-select/customer-select.component';
import { PrintSamplePickerComponent } from '../../print-formats/components/print-sample-picker/print-sample-picker.component';
import { signal } from '@angular/core';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreOrdersService } from '../../../orders/services/store-orders.service';
import { TemplateOrderSelectComponent } from './template-order-select.component';
import {
  DEMO_SAMPLE_DATA,
  TemplateSampleDataPickerComponent,
  sampleCustomerId,
  sampleDocumentId,
  sampleOrderId,
} from './template-sample-data-picker.component';

describe('TemplateSampleDataPickerComponent (QUI-1199 P8)', () => {
  let fixture: ComponentFixture<TemplateSampleDataPickerComponent>;
  const ALL = ['store:customers:read', 'store:orders:read', 'store:settings:read'];

  async function setup(channel: 'print' | 'email' | 'whatsapp', permissions: string[] = ALL) {
    const held = signal(permissions);
    await TestBed.configureTestingModule({
      imports: [TemplateSampleDataPickerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        {
          provide: AuthFacade,
          useValue: { isOwner: () => false, hasPermission: (name: string) => held().includes(name) },
        },
        { provide: StoreOrdersService, useValue: { getOrders: () => of({ data: [], pagination: {} }) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(TemplateSampleDataPickerComponent);
    fixture.componentRef.setInput('channel', channel);
    fixture.componentRef.setInput('formatType', channel === 'print' ? 'pos_sale_ticket' : null);
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const root = () => fixture.nativeElement as HTMLElement;
  const value = () => fixture.componentInstance.value();

  it('print: reuses the recent documents picker and maps its choice', async () => {
    await setup('print');
    const picker = fixture.debugElement.query(By.directive(PrintSamplePickerComponent))
      .componentInstance as PrintSamplePickerComponent;
    expect(picker.formatType()).toBe('pos_sale_ticket');
    expect(picker.selectedDocumentId()).toBeNull();

    picker.documentSelected.emit({ id: 81 });
    await settle();
    expect(value()).toEqual({ kind: 'document', id: 81 });
    expect(sampleDocumentId(value())).toBe(81);
    expect(picker.selectedDocumentId()).toBe(81);

    picker.documentSelected.emit({ id: null });
    await settle();
    expect(value()).toEqual(DEMO_SAMPLE_DATA);
  });

  it('email: starts in «Demostración» and searches a real customer on demand', async () => {
    await setup('email');
    expect(fixture.debugElement.query(By.directive(CustomerSelectComponent))).toBeNull();
    expect(root().textContent).toContain('Vista previa con datos de ejemplo');

    (root().querySelector('[data-testid="template-sample-real"] button') as HTMLButtonElement).click();
    await settle();
    const select = fixture.debugElement.query(By.directive(CustomerSelectComponent))
      .componentInstance as CustomerSelectComponent;
    expect(value()).toEqual({ kind: 'real', customer: null, order: null });
    expect(root().textContent).toContain('Elige un cliente, una orden o ambos');

    select.selected.set({ id: 31, name: 'Ana Ruiz' });
    await settle();
    expect(sampleCustomerId(value())).toBe(31);
    expect(sampleOrderId(value())).toBeNull();
    expect(root().textContent).toContain('datos reales de este cliente');

    (root().querySelector('[data-testid="template-sample-demo"] button') as HTMLButtonElement).click();
    await settle();
    expect(value()).toEqual(DEMO_SAMPLE_DATA);
    expect(fixture.debugElement.query(By.directive(CustomerSelectComponent))).toBeNull();
    expect(fixture.debugElement.query(By.directive(TemplateOrderSelectComponent))).toBeNull();
  });

  it('H8: email and WhatsApp pick an order too; the customer and the order travel together', async () => {
    for (const channel of ['email', 'whatsapp'] as const) {
      TestBed.resetTestingModule();
      await setup(channel);
      (root().querySelector('[data-testid="template-sample-real"] button') as HTMLButtonElement).click();
      await settle();
      const orderSelect = fixture.debugElement.query(By.directive(TemplateOrderSelectComponent))
        .componentInstance as TemplateOrderSelectComponent;

      orderSelect.selected.set({ id: 905, label: 'Orden 905 · Ana Ruiz' });
      await settle();
      expect(sampleOrderId(value())).toBe(905);
      expect(sampleCustomerId(value())).toBeNull();
      expect(root().textContent).toContain('datos reales de esta orden');

      const select = fixture.debugElement.query(By.directive(CustomerSelectComponent))
        .componentInstance as CustomerSelectComponent;
      select.selected.set({ id: 31, name: 'Ana Ruiz' });
      await settle();
      expect(value()).toEqual({
        kind: 'real',
        customer: { id: 31, name: 'Ana Ruiz' },
        order: { id: 905, label: 'Orden 905 · Ana Ruiz' },
      });
      expect(root().textContent).toContain('de este cliente y de esta orden');

      orderSelect.selected.set(null);
      await settle();
      expect(sampleOrderId(value())).toBeNull();
      expect(sampleCustomerId(value())).toBe(31);
    }
  });

  it('r7 H11 · print: sin permiso de ver documentos reales no ofrece el selector (quedan los ejemplos)', async () => {
    await setup('print', ['store:templates:read']);
    expect(fixture.debugElement.query(By.directive(PrintSamplePickerComponent))).toBeNull();
    expect(value()).toEqual(DEMO_SAMPLE_DATA);
  });

  it('print: never offers customer or order', async () => {
    await setup('print');
    expect(fixture.debugElement.query(By.directive(CustomerSelectComponent))).toBeNull();
    expect(fixture.debugElement.query(By.directive(TemplateOrderSelectComponent))).toBeNull();
    expect(sampleCustomerId({ kind: 'document', id: 4 })).toBeNull();
    expect(sampleOrderId({ kind: 'document', id: 4 })).toBeNull();
  });

  it('email: opens on the customer and order the editor already had', async () => {
    await setup('email');
    fixture.componentInstance.value.set({
      kind: 'real',
      customer: { id: 7, name: 'Luis' },
      order: { id: 12, label: 'Orden 12 · Luis' },
    });
    await settle();
    const select = fixture.debugElement.query(By.directive(CustomerSelectComponent))
      .componentInstance as CustomerSelectComponent;
    expect(select.selected()?.id).toBe(7);
    expect(root().querySelector('[data-testid="template-order-selected"]')?.textContent).toContain('Orden 12');
  });

  it('r4 H5 · without the customers permission only the order search is offered, and the other way round', async () => {
    await setup('email', ['store:orders:read']);
    (root().querySelector('[data-testid="template-sample-real"] button') as HTMLButtonElement).click();
    await settle();
    expect(fixture.debugElement.query(By.directive(CustomerSelectComponent))).toBeNull();
    expect(fixture.debugElement.query(By.directive(TemplateOrderSelectComponent))).not.toBeNull();
  });

  it('r4 H5 · without customers nor orders permission «Datos reales» is not offered: examples only', async () => {
    await setup('whatsapp', []);
    expect(root().querySelector('[data-testid="template-sample-real"]')).toBeNull();
    expect(root().textContent).toContain('Vista previa con datos de ejemplo');
  });
});
