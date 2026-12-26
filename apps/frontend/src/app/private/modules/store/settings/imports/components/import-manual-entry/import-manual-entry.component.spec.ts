import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { importReviewProviders } from '../../pages/run/review/review.testing';
import { importSourceFixture } from '../../state/import-run.testing';
import { ImportManualEntryComponent, type ImportManualStart, importUnreadPages } from './import-manual-entry.component';

const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const photo = importSourceFixture({ source_id: 1, file_name: 'lista.jpg', format: 'image', pages_unread: [1] });
const scan = importSourceFixture({ source_id: 2, file_name: 'factura.pdf', format: 'pdf', pages_unread: [2, 5] });

/** Como tendero sin saldo de IA, quiero copiar a mano lo que dice mi foto, viéndola mientras escribo. */
describe('ImportManualEntry (u5-03, §14.4 «Escribir a mano» · §8.5)', () => {
  let fixture: ComponentFixture<ImportManualEntryComponent>;
  let started: ImportManualStart[];
  const show = (sources = [photo]): HTMLElement => {
    TestBed.configureTestingModule({ providers: importReviewProviders() });
    fixture = TestBed.createComponent(ImportManualEntryComponent);
    fixture.componentRef.setInput('pages', importUnreadPages(sources));
    fixture.componentRef.setInput('modules', [
      { value: 'products', label: 'Productos' },
      { value: 'customers', label: 'Clientes' },
    ]);
    fixture.componentRef.setInput('reader', () => of({ image_url: PIXEL }));
    fixture.componentRef.setInput('isOpen', true);
    started = [];
    fixture.componentInstance.started.subscribe((page) => started.push(page));
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    TestBed.tick();
    fixture.detectChanges();
    return fixture.nativeElement;
  };
  const button = (label: string): HTMLButtonElement =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('button')).find((entry) => entry.textContent!.trim() === label)!;
  const pick = (index: number, label: string): void => {
    const select = fixture.nativeElement.querySelectorAll('select')[index] as HTMLSelectElement;
    select.selectedIndex = Array.from(select.options).findIndex((option) => option.text.trim() === label);
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();
  };

  it('una foto: pregunta qué datos hay, sin elegirlos por la persona, y empieza con esa página', () => {
    const el = show();
    expect(el.textContent).toContain('Escribir a mano · lista.jpg');
    expect(el.textContent).toContain('¿Qué datos hay en esta imagen?');
    expect(el.querySelectorAll('select').length).toBe(1);
    button('Empezar a escribir').click();
    fixture.detectChanges();
    expect(started).toEqual([]);
    expect(el.textContent).toContain('Elige qué datos hay');
    pick(0, 'Productos');
    button('Empezar a escribir').click();
    expect(started).toEqual([{ source_id: 1, page: 1, target_key: 'products' }]);
  });

  it('la foto llega abierta y se puede plegar', () => {
    const el = show();
    expect(el.querySelector('app-import-page-photo img')).not.toBeNull();
    const toggle = button('Ocultar la foto');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    toggle.click();
    fixture.detectChanges();
    expect(el.querySelector('app-import-page-photo img')).toBeNull();
    expect(button('Ver la foto').getAttribute('aria-expanded')).toBe('false');
  });

  it('varias páginas de varios archivos: se elige cuál', () => {
    const el = show([photo, scan]);
    const names = Array.from(el.querySelectorAll('select')[0].options).map((option) => option.text.trim());
    expect(names).toEqual(jasmine.arrayContaining(['lista.jpg · pág. 1', 'factura.pdf · pág. 2', 'factura.pdf · pág. 5']));
    pick(0, 'factura.pdf · pág. 5');
    pick(1, 'Clientes');
    button('Empezar a escribir').click();
    expect(started).toEqual([{ source_id: 2, page: 5, target_key: 'customers' }]);
  });
});
