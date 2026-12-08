# Bank notice fixtures (QUI-1197)

RECONSTRUCTED. There are no public Bancolombia email samples, so every `.eml`
here was written from the known textual shape of the alerts (decision D10 of
`odd/tasks/qui-1197-pagos-validacion.md`). They are NOT real emails and carry no
DKIM/ARC signature.

Before enabling the payment assistant in production, replace them with 5-10 real
Bancolombia notices (incoming transfer, Bre-B, text and HTML variants), forwarded
from a real Gmail/Outlook account, and adjust `inbound/bancolombia-notice.parser.ts`
and its spec accordingly. Remove personal data (names, account numbers) from the
copies you commit.

| File | Variant |
| --- | --- |
| `bancolombia-a-text.eml` | (a) "Transferencia recibida", US amount `$150,000.00`, 24 h time |
| `bancolombia-b-html-only.eml` | (b) "Recibiste una transferencia", Colombian amount `$150.000`, 12 h time, HTML-only |
| `bancolombia-c-text.eml` | (c) "Recibiste $... por Bre-B", `1.250.000,50`, reference |
| `unknown-format.eml` | Unrecognized wording (stays `unrecognized`) |
| `not-a-bank.eml` | Mail from an unrelated sender |
