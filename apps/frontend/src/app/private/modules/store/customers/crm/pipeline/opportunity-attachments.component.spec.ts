import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { CrmService } from '../shared/crm.service';
import { CrmOpportunityAttachment } from '../shared/crm.interface';
import { OpportunityAttachmentsComponent } from './opportunity-attachments.component';

const attachment = (id: number, name: string): CrmOpportunityAttachment => ({
  id,
  file_name: name,
  mime_type: 'application/pdf',
  size_bytes: 2048,
  created_at: '2026-11-01T00:00:00Z',
  url: 'https://signed.example/' + id,
  uploaded_by: null,
});

describe('OpportunityAttachmentsComponent', () => {
  let crm: jasmine.SpyObj<CrmService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let fixture: ComponentFixture<OpportunityAttachmentsComponent>;

  const component = () => fixture.componentInstance as any;
  const host = () => fixture.nativeElement as HTMLElement;

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  beforeEach(async () => {
    crm = jasmine.createSpyObj<CrmService>('CrmService', [
      'opportunityAttachments',
      'uploadOpportunityAttachment',
      'deleteOpportunityAttachment',
    ]);
    crm.opportunityAttachments.and.returnValue(of([attachment(1, 'propuesta.pdf')]));
    crm.uploadOpportunityAttachment.and.returnValue(of(attachment(2, 'nuevo.pdf')));
    crm.deleteOpportunityAttachment.and.returnValue(of({ id: 1 }));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    await TestBed.configureTestingModule({
      imports: [OpportunityAttachmentsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmService, useValue: crm },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    })
      .overrideComponent(OpportunityAttachmentsComponent, {
        set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(OpportunityAttachmentsComponent);
    fixture.componentRef.setInput('opportunityId', 50);
    fixture.componentRef.setInput('canManage', true);
    await settle();
  });

  it('lists the attachments of the opportunity', () => {
    expect(crm.opportunityAttachments).toHaveBeenCalledWith(50);
    const rows = host().querySelectorAll('[data-testid="attachment"]');
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toContain('propuesta.pdf');
  });

  it('deletes after confirmation and tells the board', async () => {
    const changed = jasmine.createSpy('changed');
    fixture.componentInstance.changed.subscribe(changed);
    (host().querySelector('[data-testid="attachment-delete"]') as HTMLButtonElement).click();
    await settle();
    expect(dialog.confirm).toHaveBeenCalledTimes(1);
    expect(crm.deleteOpportunityAttachment).toHaveBeenCalledWith(50, 1);
    expect(host().querySelectorAll('[data-testid="attachment"]').length).toBe(0);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('keeps the attachment when the confirmation is declined', async () => {
    dialog.confirm.and.resolveTo(false);
    await component().remove(attachment(1, 'propuesta.pdf'));
    expect(crm.deleteOpportunityAttachment).not.toHaveBeenCalled();
  });

  it('hides delete and upload without manage permission', async () => {
    fixture.componentRef.setInput('canManage', false);
    await settle();
    expect(host().querySelector('[data-testid="attachment-delete"]')).toBeNull();
    expect(host().querySelector('[data-testid="attachment-input"]')).toBeNull();
  });

  it('uploads a valid file, reloads and tells the board; rejects over 10 MB', async () => {
    const changed = jasmine.createSpy('changed');
    fixture.componentInstance.changed.subscribe(changed);
    await component().upload(new File(['x'], 'a.pdf'));
    expect(crm.uploadOpportunityAttachment).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(1);

    const big = new File(['x'], 'big.pdf');
    Object.defineProperty(big, 'size', { value: 11 * 1024 * 1024 });
    await component().upload(big);
    expect(crm.uploadOpportunityAttachment).toHaveBeenCalledTimes(1);
  });
});
