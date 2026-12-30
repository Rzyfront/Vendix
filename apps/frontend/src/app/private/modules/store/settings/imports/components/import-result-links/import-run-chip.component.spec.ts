import { TestBed } from '@angular/core/testing';
import { type Observable, of, throwError } from 'rxjs';

import { importAuthStub } from '../../pages/run/review/review.testing';
import { ImportRunApi } from '../../services/import-run.api';
import { ImportRunChipComponent } from './import-run-chip.component';

describe('ImportRunChipComponent (e2-11)', () => {
  let get: jasmine.Spy;
  let removed: number;

  async function render(answer: Observable<unknown>, permissions: readonly string[]): Promise<HTMLElement> {
    removed = 0;
    get = jasmine.createSpy('get').and.returnValue(answer);
    TestBed.configureTestingModule({
      imports: [ImportRunChipComponent],
      providers: [importAuthStub(() => permissions), { provide: ImportRunApi, useValue: { get } }],
    });
    const fixture = TestBed.createComponent(ImportRunChipComponent);
    fixture.componentRef.setInput('publicId', 'run-12');
    fixture.componentInstance.removed.subscribe(() => removed++);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  for (const permission of ['store:imports:use', 'store:imports:read']) {
    it(`con ${permission} dice el número de la importación`, async () => {
      const host = await render(of({ number: 12 }), [permission]);
      expect(host.textContent!.trim()).toBe('Importación #12');
      expect(get).toHaveBeenCalledOnceWith('run-12');
    });
  }

  it('de otra tienda (el servidor no la encuentra): el chip sigue y se puede quitar', async () => {
    const host = await render(throwError(() => ({ status: 404 })), ['store:imports:use']);
    expect(host.textContent!.trim()).toBe('Importación');
    host.querySelector<HTMLButtonElement>('button[aria-label="Quitar el filtro de la importación"]')!.click();
    expect(removed).toBe(1);
  });

  it('sin permiso del importador no pregunta', async () => {
    const host = await render(of({ number: 12 }), ['store:products:read']);
    expect(host.textContent!.trim()).toBe('Importación');
    expect(get).not.toHaveBeenCalled();
  });
});
