import { isBuilderPreviewFrame, mayAttachAuthToken } from './builder-preview-frame.util';

function fakeWindow(pathname: string, framed: boolean): Window {
  const win = { location: { pathname } } as unknown as { parent: unknown; location: { pathname: string } };
  win.parent = framed ? {} : win;
  return win as unknown as Window;
}

describe('builder preview frame (QUI-1091)', () => {
  describe('isBuilderPreviewFrame', () => {
    it('is true for the app page preview route inside an iframe', () => {
      expect(isBuilderPreviewFrame(fakeWindow('/admin/apps/page-preview/product_page', true))).toBeTrue();
    });

    it('is true for the landing preview route inside an iframe', () => {
      expect(isBuilderPreviewFrame(fakeWindow('/admin/apps/landing/preview-frame', true))).toBeTrue();
    });

    it('is false when the preview route is opened as a top window', () => {
      expect(isBuilderPreviewFrame(fakeWindow('/admin/apps/page-preview/booking', false))).toBeFalse();
    });

    it('is false for any other route, framed or not', () => {
      expect(isBuilderPreviewFrame(fakeWindow('/admin/dashboard', true))).toBeFalse();
      expect(isBuilderPreviewFrame(fakeWindow('/admin/apps/page-preview/booking/extra', true))).toBeFalse();
      expect(isBuilderPreviewFrame(null)).toBeFalse();
    });
  });

  describe('mayAttachAuthToken', () => {
    const api = 'https://api.vendix.com/api';

    it('keeps the token on API calls outside a preview frame (unchanged behaviour)', () => {
      expect(mayAttachAuthToken(`${api}/ecommerce/catalog`, api, false)).toBeTrue();
      expect(mayAttachAuthToken(`${api}/store/apps`, api, false)).toBeTrue();
    });

    it('never sends the token to other hosts', () => {
      expect(mayAttachAuthToken('https://cdn.example.com/x.png', api, false)).toBeFalse();
    });

    it('calls the public storefront API anonymously inside a preview frame', () => {
      expect(mayAttachAuthToken(`${api}/ecommerce/catalog`, api, true)).toBeFalse();
      expect(mayAttachAuthToken(`${api}/ecommerce?x=1`, api, true)).toBeFalse();
      expect(mayAttachAuthToken(`${api}/ecommerce`, api, true)).toBeFalse();
    });

    it('keeps the token for admin calls inside a preview frame', () => {
      expect(mayAttachAuthToken(`${api}/store/apps`, api, true)).toBeTrue();
      expect(mayAttachAuthToken(`${api}/ecommerce-admin/x`, api, true)).toBeTrue();
    });
  });
});
