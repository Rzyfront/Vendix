import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { CustomerSelectComponent } from '../../../../../../shared/components/customer-select/customer-select.component';
import { PrintSamplePickerComponent } from '../../print-formats/components/print-sample-picker/print-sample-picker.component';
import {
  DEMO_SAMPLE_DATA,
  TemplateSampleDataPickerComponent,
  sampleCustomerId,
  sampleDocumentId,
} from './template-sample-data-picker.component';

describe('TemplateSampleDataPickerComponent (QUI-1199 P8)', () => {
  let fixture: ComponentFixture<TemplateSampleDataPickerComponent>;

  async function setup(channel: 'print' | 'email') {
    await TestBed.configureTestingModule({
      imports: [TemplateSampleDataPickerComponent],
      providers: [provideHttpClient(), provideHttpClientTesting()],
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

    (root().querySelector('[data-testid="template-sample-customer"] button') as HTMLButtonElement).click();
    await settle();
    const select = fixture.debugElement.query(By.directive(CustomerSelectComponent))
      .componentInstance as CustomerSelectComponent;
    expect(value()).toEqual(DEMO_SAMPLE_DATA);

    select.selected.set({ id: 31, name: 'Ana Ruiz' });
    await settle();
    expect(sampleCustomerId(value())).toBe(31);
    expect(root().textContent).toContain('datos reales de este cliente');

    (root().querySelector('[data-testid="template-sample-demo"] button') as HTMLButtonElement).click();
    await settle();
    expect(value()).toEqual(DEMO_SAMPLE_DATA);
    expect(fixture.debugElement.query(By.directive(CustomerSelectComponent))).toBeNull();
  });

  it('email: opens on the customer the editor already had', async () => {
    await setup('email');
    fixture.componentInstance.value.set({ kind: 'customer', customer: { id: 7, name: 'Luis' } });
    await settle();
    const select = fixture.debugElement.query(By.directive(CustomerSelectComponent))
      .componentInstance as CustomerSelectComponent;
    expect(select.selected()?.id).toBe(7);
  });
});
