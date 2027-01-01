import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { DocumentPrintService } from '../../../../../../shared/services/print';
import { LoyaltyPosterService, type LoyaltyPoster } from './loyalty-poster.service';

const POSTER: LoyaltyPoster = {
  store_name: 'Café <b>Sol</b>',
  logo_url: null,
  design: { name: 'Tarjeta', card_title: null, bg_color: '#A5301E', fg_color: '#FFFFFF', accent_color: '#F5B83D', icon: 'star' },
  stamps_required: 8,
  reward: 'Hamburguesa gratis',
  qr: { url: 'https://sol.example.com/fidelidad', image: 'data:image/png;base64,AA==' },
};

describe('Hoja con el QR de fidelidad (QUI-1492)', () => {
  let service: LoyaltyPosterService;
  let print: jasmine.Spy;

  beforeEach(() => {
    print = jasmine.createSpy('printHtmlDocument').and.resolveTo();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DocumentPrintService, useValue: { printHtmlDocument: print } },
      ],
    });
    service = TestBed.inject(LoyaltyPosterService);
  });

  it('dice qué se gana y lleva el QR y su dirección', async () => {
    await service.print(POSTER, 'a4');
    const html = print.calls.mostRecent().args[0] as string;
    expect(html).toContain('Completa 8 sellos y gana: Hamburguesa gratis');
    expect(html).toContain('src="data:image/png;base64,AA=="');
    expect(html).toContain('sol.example.com/fidelidad');
    expect(html).toMatch(/\.qr \{[^}]*background: #fff; color: #000/);
  });

  it('el nombre de la tienda no puede meter código en la hoja', () => {
    const html = service.html(POSTER, 'a4');
    expect(html).toContain('Café &lt;b&gt;Sol&lt;/b&gt;');
    expect(html).not.toContain('<b>Sol');
  });

  it('cada tamaño usa su papel', () => {
    const page = (size: 'a4' | 'half_letter') => /@page \{ size: ([^;]+);/.exec(service.html(POSTER, size))![1];
    expect(page('a4')).not.toBe(page('half_letter'));
  });
});
