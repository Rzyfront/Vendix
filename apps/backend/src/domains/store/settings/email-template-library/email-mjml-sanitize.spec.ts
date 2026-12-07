import { sanitizeEmailHtml } from '../../../../email/services/email-html-sanitizer';

/** Hand-written fixture that mimics what MJML compiles (QUI-1131). */
const MJML_OUTPUT = `<!doctype html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<title>Hola</title>
<!--[if !mso]><!-->
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<!--<![endif]-->
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style type="text/css">
#outlook a { padding: 0; }
body { margin: 0; padding: 0; -webkit-text-size-adjust: 100%; }
table, td { border-collapse: collapse; }
</style>
<!--[if mso]>
<noscript><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
<![endif]-->
<style type="text/css">
@media only screen and (min-width:480px) {
  .mj-column-per-100 { width:100% !important; max-width: 100%; }
}
</style>
</head>
<body style="word-spacing:normal;">
<div style="">
<!--[if mso | IE]><table align="center" border="0" cellpadding="0" cellspacing="0" class="" role="presentation" style="width:600px;" width="600" ><tr><td style="line-height:0px;font-size:0px;mso-line-height-rule:exactly;"><![endif]-->
<div style="margin:0px auto;max-width:600px;">
<table align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;"><tbody><tr>
<td style="direction:ltr;font-size:0px;padding:20px 0;text-align:center;">
<div class="mj-column-per-100 mj-outlook-group-fix" style="font-size:0px;text-align:left;direction:ltr;display:inline-block;vertical-align:top;width:100%;">
<table border="0" cellpadding="0" cellspacing="0" role="presentation" width="100%"><tbody><tr>
<td style="font-size:0px;word-break:break-word;"><div style="font-family:Arial;font-size:14px;">Hola {{customer.first_name}}</div></td>
</tr></tbody></table></div></td></tr></tbody></table></div>
<!--[if mso | IE]></td></tr></table><![endif]-->
</div>
</body>
</html>`;

describe('sanitizeEmailHtml with MJML-compiled output (QUI-1131)', () => {
  const out = sanitizeEmailHtml(MJML_OUTPUT);

  it('keeps the responsive style blocks and media queries', () => {
    expect(out).toContain('@media only screen and (min-width:480px)');
    expect(out).toContain('.mj-column-per-100');
    expect(out).toContain('border-collapse: collapse');
  });

  it('keeps the MSO conditional comments and the table layout', () => {
    expect(out).toContain('<!--[if mso | IE]><table');
    expect(out).toContain('<![endif]-->');
    expect(out).toContain('role="presentation"');
    expect(out).toContain('style="width:100%;"');
  });

  it('keeps tokens and the doctype, and still removes scripts', () => {
    expect(out).toContain('{{customer.first_name}}');
    expect(out.toLowerCase()).toContain('<!doctype html>');
    expect(sanitizeEmailHtml(`${MJML_OUTPUT}<script>alert(1)</script>`)).not.toContain(
      '<script',
    );
  });
});
