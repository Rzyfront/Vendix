import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';

import { SelectorComponent } from '../../../../../../../shared/components/index';
import { settle } from '../../../../../../../shared/testing/import-entry.testing';
import { ImportStoreChoice, ImportStorePickerModalComponent } from './import-store-picker-modal.component';

const CENTRO: ImportStoreChoice = { slug: 'centro', name: 'Tienda Centro' };
const NORTE: ImportStoreChoice = { slug: 'norte', name: 'Tienda Norte' };

/** Como administrador de la organización, quiero elegir desde qué tienda importo. */
describe('ImportStorePickerModalComponent (u5-19, SP33)', () => {
  let fixture: ComponentFixture<ImportStorePickerModalComponent>;
  let picked: string[];

  async function render(stores: ImportStoreChoice[]): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [ImportStorePickerModalComponent],
      providers: [provideZonelessChangeDetection()],
    });
    fixture = TestBed.createComponent(ImportStorePickerModalComponent);
    fixture.componentRef.setInput('stores', stores);
    fixture.componentRef.setInput('isOpen', true);
    picked = [];
    fixture.componentInstance.picked.subscribe((slug) => picked.push(slug));
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  const selector = (): SelectorComponent => fixture.debugElement.query(By.directive(SelectorComponent)).componentInstance;
  const primary = (root: HTMLElement): HTMLButtonElement =>
    Array.from(root.querySelectorAll('button')).find((b) => b.textContent!.includes('Abrir el importador'))!;

  it('lista las tiendas y no deja una elegida de antemano', async () => {
    await render([CENTRO, NORTE]);
    expect(selector().options().map((option) => option.label)).toEqual(['Tienda Centro', 'Tienda Norte']);
    primary(fixture.nativeElement).click();
    expect(picked).toEqual([]);
  });

  it('sin elegir, el botón sigue activo y dice qué falta', async () => {
    const root = await render([CENTRO, NORTE]);
    expect(primary(root).disabled).toBeFalse();
    primary(root).click();
    await settle(fixture);
    expect(root.textContent).toContain('Elige una tienda para continuar');
    selector().valueChange.emit('norte');
    await settle(fixture);
    expect(root.textContent).not.toContain('Elige una tienda para continuar');
    primary(root).click();
    expect(picked).toEqual(['norte']);
  });

  it('con una sola tienda ya viene elegida', async () => {
    const root = await render([CENTRO]);
    primary(root).click();
    expect(picked).toEqual(['centro']);
  });

  it('al volver a abrir no recuerda la elección anterior', async () => {
    const root = await render([CENTRO, NORTE]);
    selector().valueChange.emit('norte');
    fixture.componentRef.setInput('isOpen', false);
    await settle(fixture);
    fixture.componentRef.setInput('isOpen', true);
    await settle(fixture);
    primary(root).click();
    expect(picked).toEqual([]);
  });
});
