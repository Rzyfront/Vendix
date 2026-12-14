import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { CrmService } from '../shared/crm.service';
import { CrmTag, CustomerCrmMemberships } from '../shared/crm.interface';
import { OpportunityTagsModalComponent } from './opportunity-tags-modal.component';

const tag = (id: number): CrmTag => ({ id, name: `Tag ${id}`, color: null, group_name: null, description: null });

describe('OpportunityTagsModalComponent', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let fixture: ComponentFixture<OpportunityTagsModalComponent>;
  const host = () => fixture.nativeElement as HTMLElement;
  const chips = () => Array.from(host().querySelectorAll('[aria-pressed]')) as HTMLButtonElement[];

  beforeEach(async () => {
    crm = jasmine.createSpyObj<CrmService>('CrmService', ['tags', 'memberships', 'setTags']);
    crm.tags.and.returnValue(of([tag(1), tag(2), tag(3)]));
    crm.memberships.and.returnValue(of([{ customer_id: 7, tags: [tag(2)], segments: [] }]));
    crm.setTags.and.returnValue(of([]));
    await TestBed.configureTestingModule({
      imports: [OpportunityTagsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmService, useValue: crm },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(OpportunityTagsModalComponent);
    fixture.componentRef.setInput('customer', { id: 7, first_name: 'Carla', last_name: 'Ruiz' });
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  });

  it('starts from the customer tags and saves the toggled set with setTags', async () => {
    expect(chips().map((chip) => chip.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
    const saved = jasmine.createSpy('saved');
    fixture.componentInstance.saved.subscribe(saved);
    chips()[0].click();
    chips()[1].click();
    fixture.detectChanges();
    const footerSave = Array.from(host().querySelectorAll('app-button')).find((button) =>
      button.textContent?.includes('Guardar'),
    ) as HTMLElement;
    footerSave.querySelector('button')!.click();
    await fixture.whenStable();
    expect(crm.setTags).toHaveBeenCalledWith(7, [1]);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('shows the active tags tinted, not as a solid fill', () => {
    const active = chips()[1];
    expect(active.className).toContain('bg-primary/15');
    expect(active.className).not.toContain('text-white');
  });

  const flush = async () => {
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  };
  const saveButton = () =>
    (Array.from(host().querySelectorAll('app-button')).find((button) =>
      button.textContent?.includes('Guardar'),
    ) as HTMLElement).querySelector('button') as HTMLButtonElement;
  const reopen = async (customerId: number) => {
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('customer', { id: customerId, first_name: 'Otro', last_name: 'Cliente' });
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
  };

  it('does not save when the tags of the customer could not be loaded', async () => {
    crm.memberships.and.returnValue(throwError(() => new Error('offline')));
    await reopen(8);
    await flush();
    expect(host().querySelector('[data-testid="tags-load-error"]')).not.toBeNull();
    expect(chips().length).toBe(0);
    expect(saveButton().disabled).toBeTrue();
    await fixture.componentInstance.save();
    expect(crm.setTags).not.toHaveBeenCalled();
  });

  it('retries the load after a failure and then saves for that customer', async () => {
    crm.memberships.and.returnValue(throwError(() => new Error('offline')));
    await reopen(8);
    await flush();
    crm.memberships.and.returnValue(of([{ customer_id: 8, tags: [tag(3)], segments: [] }]));
    (host().querySelector('[data-testid="tags-load-error"] app-button button') as HTMLButtonElement).click();
    await flush();
    expect(chips().map((chip) => chip.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true']);
    await fixture.componentInstance.save();
    expect(crm.setTags).toHaveBeenCalledWith(8, [3]);
  });

  it('ignores a late answer of the previous customer', async () => {
    const slow = new Subject<CustomerCrmMemberships[]>();
    crm.memberships.and.returnValues(slow.asObservable(), of([{ customer_id: 9, tags: [tag(1)], segments: [] }]));
    await reopen(8);
    await reopen(9);
    await flush();
    slow.next([{ customer_id: 8, tags: [tag(2), tag(3)], segments: [] }]);
    slow.complete();
    await flush();
    expect(chips().map((chip) => chip.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
    await fixture.componentInstance.save();
    expect(crm.setTags).toHaveBeenCalledWith(9, [1]);
  });
});
