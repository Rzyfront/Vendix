import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import { DialogService, ToastService } from '../../../../../shared/components/index';
import { OfficialFiscalAdminService } from '../official-fiscal.service';
import { ReferenceDocumentsComponent } from './reference-documents.component';

describe('ReferenceDocumentsComponent (QUI-1208)', () => {
  const setup = async () => {
    const api = jasmine.createSpyObj<OfficialFiscalAdminService>('OfficialFiscalAdminService', [
      'getDocuments',
      'createDocument',
      'updateDocument',
      'archiveDocument',
    ]);
    api.getDocuments.and.returnValue(of([]));
    api.createDocument.and.returnValue(of({}));
    api.updateDocument.and.returnValue(of({}));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: OfficialFiscalAdminService, useValue: api },
        { provide: ApiErrorService, useValue: { humanize: (_e: unknown, f: string) => f } },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(false) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    const fixture = TestBed.createComponent(ReferenceDocumentsComponent);
    await fixture.whenStable();
    return { cmp: fixture.componentInstance, api };
  };
  const file = (name: string, size = 10) => {
    const result = new File(['x'], name);
    Object.defineProperty(result, 'size', { value: size });
    return result;
  };

  it('acepta PDF, Excel y CSV; rechaza otro tipo o más de 20 MB', async () => {
    const { cmp } = await setup();
    for (const name of ['a.pdf', 'a.XLSX', 'a.csv']) {
      cmp.onFile(file(name));
      expect(cmp.fileError()).toBeNull();
    }
    cmp.onFile(file('a.exe'));
    expect(cmp.fileError()).toContain('PDF, Excel o CSV');
    expect(cmp.file()).toBeNull();
    cmp.onFile(file('a.pdf', 20 * 1024 * 1024 + 1));
    expect(cmp.fileError()).toContain('20 MB');
  });

  it('sube con nombre, fuente, año y vigencia; no lo publica solo', async () => {
    const { cmp, api } = await setup();
    cmp.openCreate();
    cmp.form.patchValue({ title: 'Tabla 2026', source: 'DIAN', year: 2026, valid_from: '2026-01-01' });
    cmp.save();
    expect(api.createDocument).not.toHaveBeenCalled();
    const pdf = file('tabla.pdf');
    cmp.onFile(pdf);
    cmp.save();
    expect(api.createDocument).toHaveBeenCalledOnceWith(
      { title: 'Tabla 2026', source: 'DIAN', year: 2026, valid_from: '2026-01-01', valid_until: '' },
      pdf,
    );
    expect(api.updateDocument).not.toHaveBeenCalled();
  });
});
