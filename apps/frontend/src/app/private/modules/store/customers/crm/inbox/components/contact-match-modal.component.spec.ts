import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CrmContactMatch } from '../crm-inbox.interface';
import { ContactMatchModalComponent } from './contact-match-modal.component';

/** QUI-1263: every text of the two windows is read whole, at any width. */
describe('ContactMatchModalComponent · textos completos', () => {
  const frame = window.frameElement as HTMLElement | null;
  const match = (id: number): CrmContactMatch => ({
    id,
    first_name: 'María Fernanda de los Ángeles',
    last_name: 'Rodríguez Santamaría Echavarría del Castillo',
    legal_name: null,
    email: 'maria.fernanda.rodriguez.santamaria@correo-empresarial.co',
    phone: '3005551234',
    document_number: `10${id}`,
  });
  let fixture: ComponentFixture<ContactMatchModalComponent>;

  /**
   * The test bundle loads every sheet. This one, of another page, hides the
   * overflow of every element and is not on this screen.
   */
  const foreign = () =>
    Array.from(document.styleSheets).filter((sheet) =>
      Array.from(sheet.cssRules).some(
        (rule) => rule instanceof CSSStyleRule && rule.selectorText === '.flex.gap-2.items-center',
      ),
    );
  let disabled: CSSStyleSheet[] = [];

  beforeEach(() => {
    disabled = foreign();
    for (const sheet of disabled) sheet.disabled = true;
  });

  afterEach(() => {
    for (const sheet of disabled) sheet.disabled = false;
    frame?.style.removeProperty('width');
  });

  /** Elements whose text does not fit and is hidden. */
  const cut = (host: HTMLElement): string[] =>
    Array.from(host.querySelectorAll<HTMLElement>('h3, p, span'))
      .filter((el) => {
        const style = getComputedStyle(el);
        return style.overflowX !== 'visible' && el.scrollWidth > el.clientWidth;
      })
      .map((el) => el.textContent?.trim() ?? '');

  for (const width of [360, 660, 1280]) {
    for (const mode of ['duplicate', 'choose'] as const) {
      it(`${mode} a ${width}px`, async () => {
        if (!frame) return pending('needs the karma iframe');
        frame.style.width = `${width}px`;
        TestBed.configureTestingModule({
          imports: [ContactMatchModalComponent],
          providers: [provideZonelessChangeDetection()],
        });
        fixture = TestBed.createComponent(ContactMatchModalComponent);
        fixture.componentRef.setInput('mode', mode);
        fixture.componentRef.setInput('noun', 'usuario de WhatsApp');
        fixture.componentRef.setInput('matches', [match(1), match(2)]);
        fixture.componentRef.setInput('isOpen', true);
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();

        const host = fixture.nativeElement as HTMLElement;
        expect(window.innerWidth).toBe(width);
        expect(host.textContent).toContain(
          mode === 'duplicate'
            ? 'Puedes vincularle esta conversación.'
            : 'Varios clientes tienen este usuario de WhatsApp. Elige quién escribe.',
        );
        expect(cut(host)).toEqual([]);
      });
    }
  }
});
