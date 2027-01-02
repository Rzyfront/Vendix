import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { AppType, DomainConfig } from '../models/domain-config.interface';
import { ManifestService } from './manifest.service';

describe('ManifestService: color de la barra del navegador', () => {
  let doc: Document;
  let service: ManifestService;

  const config = (environment: AppType, primary?: string) =>
    ({
      environment,
      customConfig: { branding: { primary_color: primary } },
    }) as unknown as DomainConfig;

  const themeColor = () =>
    doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content;

  beforeEach(() => {
    doc = document.implementation.createHTMLDocument('test');
    TestBed.configureTestingModule({
      providers: [ManifestService, { provide: DOCUMENT, useValue: doc }],
    });
    service = TestBed.inject(ManifestService);
  });

  it('vendix.online usa el verde Vendix aunque el dominio guarde otro color', () => {
    service.applyManifest(config(AppType.VENDIX_LANDING, '#7ED7A5'));
    expect(themeColor()).toBe('#29EC71');
  });

  it('una tienda conserva su color, y sin color el de siempre', () => {
    service.applyManifest(config(AppType.STORE_ECOMMERCE, '#AA3300'));
    expect(themeColor()).toBe('#AA3300');
    service.applyManifest(config(AppType.STORE_ECOMMERCE));
    expect(themeColor()).toBe('#2F6F4E');
  });
});
