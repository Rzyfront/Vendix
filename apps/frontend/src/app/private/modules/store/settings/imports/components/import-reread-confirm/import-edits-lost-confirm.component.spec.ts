import { TestBed } from '@angular/core/testing';

import { importReviewProviders } from '../../pages/run/review/review.testing';
import { type ImportEditsLostBy, ImportEditsLostConfirmComponent } from './import-edits-lost-confirm.component';

/** Como dueño, antes de dejar por fuera una página, quiero saber cuántas correcciones mías se van con ella. */
describe('ImportEditsLostConfirm (u5-41)', () => {
  const show = (by: ImportEditsLostBy, edits: number) => {
    TestBed.configureTestingModule({ providers: importReviewProviders() });
    const fixture = TestBed.createComponent(ImportEditsLostConfirmComponent);
    fixture.componentRef.setInput('by', by);
    fixture.componentRef.setInput('edits', edits);
    fixture.detectChanges();
    const confirmed = jasmine.createSpy('confirmed');
    const closed = jasmine.createSpy('closed');
    fixture.componentInstance.confirmed.subscribe(confirmed);
    fixture.componentInstance.closed.subscribe(closed);
    const el: HTMLElement = fixture.nativeElement;
    const press = (label: string) =>
      Array.from(el.querySelectorAll('button')).find((button) => button.textContent!.trim() === label)!.click();
    return { el, press, confirmed, closed };
  };

  for (const [by, title, confirm] of [
    ['exclude', '¿Excluir y perder tus correcciones?', 'Excluir'],
    ['skip_ai', '¿Seguir sin IA y perder tus correcciones?', 'Seguir sin IA'],
  ] as const) {
    it(`«${confirm}»: dice cuántas se pierden y solo sigue si la persona confirma`, () => {
      const { el, press, confirmed, closed } = show(by, 2);
      expect(el.textContent).toContain(title);
      expect(el.textContent).toContain('Perderás 2 ediciones.');
      press('Cancelar');
      expect(closed).toHaveBeenCalledTimes(1);
      expect(confirmed).not.toHaveBeenCalled();
      press(confirm);
      expect(confirmed).toHaveBeenCalledTimes(1);
    });
  }

  it('una sola, en singular', () => {
    expect(show('exclude', 1).el.textContent).toContain('Perderás 1 edición.');
  });
});
