import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { CrmInboxService } from './crm-inbox.service';

describe('CrmInboxService · nota interna (QUI-1254 r1 H2)', () => {
  let service: CrmInboxService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(CrmInboxService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('sends the note with its client_request_id so a retry is not saved twice', async () => {
    const saved = firstValueFrom(service.addNote(5, 'Pidió envío a Medellín', 'req-note-0001'));

    const request = http.expectOne(`${service.baseUrl}/5/notes`);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({
      body: 'Pidió envío a Medellín',
      client_request_id: 'req-note-0001',
    });
    request.flush({ success: true, data: { id: 801, channel: 'internal_note' } });

    expect(await saved).toEqual(jasmine.objectContaining({ id: 801 }));
  });
});
