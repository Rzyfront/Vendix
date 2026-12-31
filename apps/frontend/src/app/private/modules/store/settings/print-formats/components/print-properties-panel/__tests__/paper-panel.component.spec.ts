import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { By } from '@angular/platform-browser';

import { PrintPaperPanelComponent } from '../paper-panel.component';
import {
  PrintFormatDefinition,
  PrintFormatType,
} from '../../../../../../../../core/models/print-formats.model';
import { DocumentPrintService } from '../../../../../../../../shared/services/print/document-print.service';
import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { SettingsCenterService } from '../../../../center/settings-center.service';

/**
 * pos-venta-completada R5/R6.2 — checkbox «Impresión automática» del panel
 * Papel para el ticket POS y la factura electrónica POS.
 */
describe('PrintPaperPanelComponent — impresión automática POS (R5/R6.2)', () => {
  let fixture: ComponentFixture<PrintPaperPanelComponent>;
  let component: PrintPaperPanelComponent;
  const settings = signal<any>(null);
  const sections = signal<{ groups: { id: string }[] }[]>([]);

  const definition = (auto_print?: boolean): PrintFormatDefinition =>
    ({
      paper: {
        format: 'thermal_80',
        width_mm: 80,
        is_roll: true,
        copies: 1,
        ...(auto_print === undefined ? {} : { auto_print }),
      },
      sections: [],
      columns: [],
    }) as unknown as PrintFormatDefinition;

  const render = (formatType: PrintFormatType, def: PrintFormatDefinition) => {
    fixture = TestBed.createComponent(PrintPaperPanelComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('definition', def);
    fixture.componentRef.setInput('formatType', formatType);
    fixture.detectChanges();
  };

  const checkbox = (): HTMLInputElement =>
    fixture.debugElement.query(By.css('#print-format-auto-print')).nativeElement;

  beforeEach(async () => {
    settings.set(null);
    sections.set([{ groups: [{ id: 'despachos' }] }]);
    await TestBed.configureTestingModule({
      imports: [PrintPaperPanelComponent],
      providers: [
        provideRouter([]),
        { provide: DocumentPrintService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings } },
        { provide: SettingsCenterService, useValue: { sections } },
      ],
    }).compileComponents();
  });

  it('R5: ticket POS sin flag se ve APAGADO', () => {
    render('pos_sale_ticket', definition());
    expect(component.autoPrintChecked()).toBe(false);
  });

  it('R5: ticket POS con flag explícito se ve encendido y no depende de la emisión automática', () => {
    render('pos_sale_ticket', definition(true));
    expect(component.autoPrintChecked()).toBe(true);
    expect(component.autoPrintBlockedByAutoEmit()).toBe(false);
  });

  it('dispatch/kitchen conservan su lectura heredada (ausente = encendido)', () => {
    render('dispatch_ticket', definition());
    expect(component.autoPrintChecked()).toBe(true);
  });

  it('despacho: muestra lo que decide Industria → Despachos en envíos y lo enlaza, sin otra casilla', () => {
    const line = () =>
      fixture.debugElement.query(By.css('[data-testid="shipping-ticket-print"]'))
        .nativeElement as HTMLElement;
    settings.set({ dispatch: { ticket_print: 'on_dispatch' } });
    render('dispatch_ticket', definition(true));
    expect(line().textContent).toContain('Envíos a domicilio: Al despachar');
    expect(line().querySelector('a')!.getAttribute('href')).toBe(
      '/admin/configuracion/industria/despachos?ajuste=tiquete-despacho',
    );

    // Sin elección, la casilla del formato todavía decide la venta.
    settings.set({ restaurant: { kitchen_mode: 'physical' } });
    fixture.detectChanges();
    expect(line().textContent).toContain('Ambos');
    fixture.componentRef.setInput('definition', definition(false));
    fixture.detectChanges();
    expect(line().textContent).toContain('Al despachar');
  });

  it('despacho: sin acceso a Industria → Despachos no ofrece el enlace', () => {
    sections.set([{ groups: [{ id: 'reparto' }] }]);
    settings.set({ dispatch: { ticket_print: 'on_dispatch' } });
    render('dispatch_ticket', definition(true));
    const line = fixture.debugElement.query(By.css('[data-testid="shipping-ticket-print"]'))
      .nativeElement as HTMLElement;
    expect(line.textContent).toContain('Envíos a domicilio: Al despachar');
    expect(line.querySelector('a')).toBeNull();
  });

  it('R6.2: FE POS con emisión automática apagada ⇒ checkbox deshabilitado, apagado y con enlace a Facturación', async () => {
    settings.set({ invoicing: { pos: { auto_emit: false } } });
    render('pos_electronic_invoice', definition(true));
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.autoPrintBlockedByAutoEmit()).toBe(true);
    expect(component.autoPrintChecked()).toBe(false);
    expect(checkbox().disabled).toBe(true);
    const hint = fixture.debugElement.query(By.css('[data-testid="auto-print-needs-auto-emit"]'));
    expect(hint.nativeElement.textContent).toContain('Activa primero la emisión automática en mostrador');
    expect(hint.query(By.css('a')).nativeElement.getAttribute('href')).toBe('/admin/settings/general/facturacion');

    const emitted: PrintFormatDefinition[] = [];
    component.definitionChanged.subscribe((d) => emitted.push(d));
    component.setAutoPrint(true);
    expect(emitted).toEqual([]);
  });

  it('R6.2: FE POS con emisión automática encendida ⇒ se puede encender o dejar apagado', async () => {
    settings.set({ invoicing: { pos: { auto_emit: true } } });
    render('pos_electronic_invoice', definition());
    await fixture.whenStable();
    fixture.detectChanges();

    expect(checkbox().disabled).toBe(false);
    expect(component.autoPrintChecked()).toBe(false);

    const emitted: PrintFormatDefinition[] = [];
    component.definitionChanged.subscribe((d) => emitted.push(d));
    component.setAutoPrint(true);
    expect(emitted[0].paper.auto_print).toBe(true);
  });
});
