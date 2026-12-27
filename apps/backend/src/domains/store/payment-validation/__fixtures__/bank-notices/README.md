# Bank notice fixtures (QUI-1197)

RECONSTRUCTED. There are no public Bancolombia email samples, so every `.eml`
here was written from the known textual shape of the alerts (decision D10 of
`odd/tasks/qui-1197-pagos-validacion.md`). They are NOT real emails and carry no
DKIM/ARC signature.

Before enabling the payment assistant in production, replace them with 5-10 real
Bancolombia notices (incoming transfer, Bre-B, text and HTML variants), forwarded
from a real Gmail/Outlook account, and adjust `inbound/bancolombia-notice.parser.ts`
(the original of each notice can be downloaded with
`GET /store/payment-center/notices/:id/raw` while it exists, D18)
and its spec accordingly. Remove personal data (names, account numbers) from the
copies you commit.

| File | Variant |
| --- | --- |
| `bancolombia-a-text.eml` | (a) "Transferencia recibida", US amount `$150,000.00`, 24 h time |
| `bancolombia-b-html-only.eml` | (b) "Recibiste una transferencia", Colombian amount `$150.000`, 12 h time, HTML-only |
| `bancolombia-c-text.eml` | (c) "Recibiste $... por Bre-B", `1.250.000,50`, reference |
| `bancolombia-d-multipart-stub.eml` | (d) D18: text part is a «ver en el navegador» stub, HTML table (quoted-printable) with `COP 1.234.567,89`, `****1234`, date in words and time apart |
| `bancolombia-e-no-account.eml` | (e) D18: readable amount and time, no destination account → `partial` («Sin leer / revisar») |
| `bancolombia-f-an-subdomain.eml` | (f) Structure of a real notice (T153): sender and signer `an.notificacionesbancolombia.com`, second signature of the sending provider, `**1234`, two-digit year. All data is INVENTED; specs sign it with their own keys |
| `nequi-a-breb.eml` | QUI-1450: structure of a real Nequi Bre-B notice (sentence, order and layout of the HTML). All data is INVENTED and it is unsigned: the real signing domain is still unknown |
| `unknown-format.eml` | Unrecognized wording (stays `unrecognized`) |
| `not-a-bank.eml` | Mail from an unrelated sender |
