import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of, throwError } from 'rxjs';
import { ToastService } from '../components/toast/toast.service';
import { openDocumentFromQuery } from './open-document-from-query.util';

/** FT1 (fix P2-3): el enlace «Documento origen» abre el documento, no la lista. */
describe('openDocumentFromQuery', () => {
  const setup = (query: Record<string, string>, load: (id: number) => any) => {
    const params$ = new BehaviorSubject(convertToParamMap(query));
    const opened: Array<{ id: number }> = [];
    const toast = jasmine.createSpyObj<ToastService>('ToastService', ['error']);

    @Component({ standalone: true, template: '' })
    class HostComponent {
      constructor() {
        openDocumentFromQuery<{ id: number }>('expenseId', load, (doc) => opened.push(doc));
      }
    }

    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [
        { provide: ActivatedRoute, useValue: { queryParamMap: params$.asObservable() } },
        { provide: ToastService, useValue: toast },
      ],
    });
    TestBed.createComponent(HostComponent);
    return { opened, toast, params$ };
  };

  it('abre el detalle del documento del parámetro', () => {
    const load = jasmine.createSpy('load').and.callFake((id: number) => of({ data: { id } }));
    const { opened } = setup({ expenseId: '11' }, load);
    expect(load).toHaveBeenCalledOnceWith(11);
    expect(opened).toEqual([{ id: 11 }]);
  });

  it('sin parámetro o con un valor inválido no carga nada', () => {
    const load = jasmine.createSpy('load');
    const { opened, params$ } = setup({}, load);
    params$.next(convertToParamMap({ expenseId: 'abc' }));
    params$.next(convertToParamMap({ expenseId: '-3' }));
    expect(load).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
  });

  it('documento ajeno o inexistente: muestra el error y deja la lista', () => {
    const load = jasmine
      .createSpy('load')
      .and.returnValue(throwError(() => ({ error: { message: 'Gasto no encontrado' } })));
    const { opened, toast } = setup({ expenseId: '99' }, load);
    expect(toast.error).toHaveBeenCalled();
    expect(opened).toEqual([]);
  });
});
