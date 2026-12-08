import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Component, ViewChild } from '@angular/core';
import { PrintFormatDefinition } from '../../../../../../../../core/models/print-formats.model';
import { PrintCanvasComponent } from '../print-canvas.component';
import { DocumentPrintService } from '../../../../../../../../shared/services/print/document-print.service';

/**
 * QUI-1199 — soltar una variable en el lienzo.
 *
 * E-P3: la sección nueva recibía `order = ancla + 0.5` y el esquema del
 *       backend exige enteros, así que guardar respondía 422.
 * E-P1: la variable se escribía `{{ ruta }}` con espacios; ahora va en la
 *       forma compacta `{{ruta}}`, la misma del resto del editor.
 */
@Component({
  standalone: true,
  imports: [PrintCanvasComponent],
  template: `
    <app-print-canvas
      [definition]="definition"
      (definitionChanged)="onDefinitionChanged($event)"
    ></app-print-canvas>
  `,
})
class HostComponent {
  definition: PrintFormatDefinition = {
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, copies: 1 },
    sections: [
      { id: 's_header', type: 'header', title: 'Cabecera', enabled: true, order: 1 },
      { id: 's_footer', type: 'footer', title: 'Pie', enabled: true, order: 2 },
    ],
  };
  lastDefinition: PrintFormatDefinition | null = null;

  @ViewChild(PrintCanvasComponent) canvas!: PrintCanvasComponent;

  onDefinitionChanged(d: PrintFormatDefinition): void {
    this.lastDefinition = d;
  }
}

interface CanvasDropInternals {
  onDrop(event: DragEvent): void;
  clientXToMm(clientX: number): number;
  clientYToMm(clientY: number): number;
}

describe('PrintCanvasComponent — soltar variables (QUI-1199 E-P1/E-P3)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;
  let internals: CanvasDropInternals;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      // El panel de papel (hijo del lienzo) inyecta el servicio de impresión;
      // este spec no imprime.
      providers: [{ provide: DocumentPrintService, useValue: {} }],
    }).compileComponents();
    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
    fixture.detectChanges();
    internals = host.canvas as unknown as CanvasDropInternals;
  });

  function drop(payload: { mime?: string; text?: string }, atMm: { x: number; y: number }): void {
    spyOn(internals, 'clientXToMm').and.returnValue(atMm.x);
    spyOn(internals, 'clientYToMm').and.returnValue(atMm.y);
    const data = new DataTransfer();
    if (payload.mime) data.setData('application/x-vendix-token', payload.mime);
    if (payload.text) data.setData('text/plain', payload.text);
    internals.onDrop(new DragEvent('drop', { dataTransfer: data }));
  }

  function sectionIdsAndOrders(): Array<[string, number]> {
    return (host.lastDefinition?.sections ?? []).map((s) => [s.id.startsWith('sec_dropped_') ? 'new' : s.id, s.order]);
  }

  it('fuera de toda región agrega la sección al final con órdenes enteros consecutivos', () => {
    drop({ mime: JSON.stringify({ token: '{{document.number}}', path: 'document.number' }) }, { x: -500, y: -500 });

    expect(sectionIdsAndOrders()).toEqual([
      ['s_header', 0],
      ['s_footer', 1],
      ['new', 2],
    ]);
    const added = host.lastDefinition!.sections[2];
    expect(added.custom_content).toBe('{{document.number}}');
    expect(host.lastDefinition!.sections.every((s) => Number.isInteger(s.order))).toBeTrue();
  });

  it('sobre una región la inserta justo después de su sección, sin órdenes decimales', () => {
    const header = host.canvas.regions().find((r) => r.anchorId === 's_header');
    expect(header).withContext('región de la cabecera').toBeDefined();
    drop(
      { mime: JSON.stringify({ path: 'store.name' }) },
      { x: header!.x_mm + header!.width_mm / 2, y: header!.y_mm + header!.height_mm / 2 },
    );

    expect(sectionIdsAndOrders()).toEqual([
      ['s_header', 0],
      ['new', 1],
      ['s_footer', 2],
    ]);
  });

  it('el respaldo text/plain con llaves no anida llaves', () => {
    drop({ text: '{{customer.name}}' }, { x: -500, y: -500 });
    expect(host.lastDefinition!.sections[2].custom_content).toBe('{{customer.name}}');
  });
});
