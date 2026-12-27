import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { DianConfigApiService } from '../../../services/dian';
import { NotePrefixNoticeComponent, type NotePrefixTaken } from './note-prefix-notice.component';

describe('NotePrefixNoticeComponent (QUI-1431)', () => {
  const TAKEN = { data: { used_elsewhere: true, suggested_prefix: 'NC3U' } };
  const FREE = { data: { used_elsewhere: false, suggested_prefix: null } };
  let checkNotePrefix: jasmine.Spy;

  beforeEach(() => {
    jasmine.clock().install();
    checkNotePrefix = jasmine
      .createSpy('checkNotePrefix')
      .and.callFake((_type: string, prefix: string) => of(prefix === 'NCVS' ? TAKEN : FREE));
  });
  afterEach(() => jasmine.clock().uninstall());

  function mount(documentType: string, prefix: string | null) {
    TestBed.configureTestingModule({
      imports: [NotePrefixNoticeComponent],
      providers: [{ provide: DianConfigApiService, useValue: { checkNotePrefix } }],
    });
    const fixture = TestBed.createComponent(NotePrefixNoticeComponent);
    const taken: NotePrefixTaken[] = [];
    fixture.componentInstance.taken.subscribe((value) => taken.push(value));
    const settle = () => {
      fixture.detectChanges();
      jasmine.clock().tick(301);
      fixture.detectChanges();
      return (fixture.nativeElement as HTMLElement).textContent?.trim() ?? '';
    };
    const type = (value: string | null) => {
      fixture.componentRef.setInput('prefix', value);
      return settle();
    };
    fixture.componentRef.setInput('documentType', documentType);
    fixture.componentRef.setInput('prefix', prefix);
    return { fixture, settle, type, taken };
  }

  it('avisa con el prefijo ocupado y propone uno libre; al cambiarlo, el aviso se va', () => {
    const { settle, type, taken } = mount('credit_note', 'NCVS');
    const text = settle();
    expect(text).toContain('ya usa el prefijo NCVS');
    expect(text).toContain('por ejemplo NC3U');
    expect(taken).toEqual([{ prefix: 'NCVS', suggestedPrefix: 'NC3U' }]);
    expect(type('NCVE')).toBe('');
  });

  it('no consulta en facturas ni sin prefijo', () => {
    const { settle, type } = mount('sales_invoice', 'FE');
    expect(settle()).toBe('');
    expect(type(null)).toBe('');
    expect(checkNotePrefix).not.toHaveBeenCalled();
  });

  it('si la consulta falla no muestra nada y sigue revisando lo siguiente', () => {
    checkNotePrefix.and.returnValue(throwError(() => new Error('500')));
    const { settle, type } = mount('credit_note', 'NCAA');
    expect(settle()).toBe('');
    checkNotePrefix.and.returnValue(of(TAKEN));
    expect(type('NCVS')).toContain('ya usa el prefijo NCVS');
  });
});
