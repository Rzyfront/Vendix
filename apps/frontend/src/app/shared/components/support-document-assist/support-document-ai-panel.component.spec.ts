import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';

import { SupportDocumentAiPanelComponent } from './support-document-ai-panel.component';
import { missingSummary } from './support-document-guide.component';
import {
  SUPPORT_SCAN_STORE_PATH,
  SupportDocumentScanOutcome,
  SupportDocumentScanResult,
  SupportDocumentScanService,
  buildSupportScanFormData,
  pickSupportFile,
  unsavedFilesNotice,
} from './support-document-scan.service';

const RESULT = {
  readable: true,
  missing: [{ field: 'vendor_address', label: 'La dirección del proveedor' }],
  warnings: ['Es una cotización'],
} as unknown as SupportDocumentScanResult;

const pdf = new File(['x'], 'cuenta.pdf', { type: 'application/pdf' });

describe('SupportDocumentAiPanelComponent', () => {
  let service: { scan: jasmine.Spy; resume: jasmine.Spy; forget: jasmine.Spy };

  const setup = (): ComponentFixture<SupportDocumentAiPanelComponent> => {
    TestBed.configureTestingModule({
      imports: [SupportDocumentAiPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: SupportDocumentScanService, useValue: service },
      ],
    });
    const fixture = TestBed.createComponent(SupportDocumentAiPanelComponent);
    fixture.componentRef.setInput('path', SUPPORT_SCAN_STORE_PATH);
    return fixture;
  };
  const text = (f: ComponentFixture<unknown>): string =>
    (f.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(() => {
    service = {
      scan: jasmine.createSpy('scan').and.returnValue(of(RESULT)),
      resume: jasmine.createSpy('resume').and.returnValue(null),
      forget: jasmine.createSpy('forget'),
    };
  });

  it('lee el archivo, lo entrega con la propuesta y dice qué no encontró', () => {
    const f = setup();
    const c = f.componentInstance;
    const out: SupportDocumentScanOutcome[] = [];
    c.scanned.subscribe((value) => out.push(value));
    f.detectChanges();
    c.addFiles([pdf]);
    c.start();
    f.detectChanges();

    expect(service.scan.calls.mostRecent().args.slice(0, 3)).toEqual([
      SUPPORT_SCAN_STORE_PATH,
      [pdf],
      '',
    ]);
    expect(out).toEqual([{ result: RESULT, files: [pdf], resumed: false }]);
    expect(text(f)).toContain('La dirección del proveedor');
    expect(text(f)).toContain('Es una cotización');
  });

  it('sin archivo ni texto no lee; con texto pegado sí', () => {
    const f = setup();
    f.detectChanges();
    f.componentInstance.start();
    expect(service.scan).not.toHaveBeenCalled();
    f.componentInstance.text.set('fachada 800 mil');
    f.componentInstance.start();
    expect(service.scan).toHaveBeenCalledTimes(1);
  });

  it('explica por qué un archivo queda fuera', () => {
    const f = setup();
    f.detectChanges();
    f.componentInstance.addFiles([
      new File(['x'], 'cuenta.docx', { type: 'application/msword' }),
      pdf,
      pdf,
      pdf,
      new File(['x'], 'cuarto.pdf', { type: 'application/pdf' }),
    ]);
    expect(f.componentInstance.files().length).toBe(3);
    expect(f.componentInstance.problem()).toContain('cuenta.docx');
    expect(f.componentInstance.problem()).toContain('cuarto.pdf');
  });

  it('un fallo conserva el archivo para volver a intentar', () => {
    service.scan.and.returnValue(throwError(() => new Error('sin red')));
    const f = setup();
    f.detectChanges();
    f.componentInstance.addFiles([pdf]);
    f.componentInstance.start();
    expect(f.componentInstance.failed()).toBeTrue();
    f.componentInstance.cancel();
    expect(f.componentInstance.files()).toEqual([pdf]);
    expect(service.forget).toHaveBeenCalledWith(SUPPORT_SCAN_STORE_PATH);
  });

  it('al abrir retoma la lectura que seguía en curso', () => {
    const pending = new Subject<SupportDocumentScanResult>();
    service.resume.and.returnValue(pending);
    const f = setup();
    const out: SupportDocumentScanOutcome[] = [];
    f.componentInstance.scanned.subscribe((value) => out.push(value));
    f.detectChanges();
    expect(f.componentInstance.scanning()).toBeTrue();
    pending.next(RESULT);
    expect(out).toEqual([{ result: RESULT, files: [], resumed: true }]);
    expect(f.componentInstance.result()).toBe(RESULT);
  });

  it('guarda la cuenta de cobro y no el RUT, y dice que solo queda uno', () => {
    const rut = new File(['x'], 'RUT_juana.pdf', { type: 'application/pdf' });
    const isPdf = (file: File) => file.type === 'application/pdf';
    expect(pickSupportFile([rut, pdf], isPdf)).toBe(pdf);
    expect(pickSupportFile([rut], isPdf)).toBe(rut);
    expect(pickSupportFile([], isPdf)).toBeNull();

    const notice = (files: File[], resumed = false) =>
      unsavedFilesNotice({ result: RESULT, files, resumed }, files[0] ?? null);
    expect(notice([pdf, rut])).toContain('Solo se guarda un archivo como soporte: cuenta.pdf');
    expect(notice([pdf])).toBe('');
    expect(notice([])).toBe('');
    expect(notice([], true)).toContain('no quedó adjunto');
  });

  it('arma el envío y el resumen de faltantes', () => {
    const data = buildSupportScanFormData([pdf], '  aseo ');
    expect(data.getAll('files').length).toBe(1);
    expect(data.get('text')).toBe('aseo');
    expect(
      missingSummary([
        { title: 'A', missing: ['el proveedor'] },
        { title: 'B', missing: [] },
        { title: 'C', missing: ['la fecha'] },
      ]),
    ).toBe('Falta: el proveedor, la fecha.');
    expect(missingSummary([{ title: 'A', missing: [] }])).toBe('');
  });
});
