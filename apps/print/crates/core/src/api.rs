//! Contrato `v1` con Vendix (`SERVIDOR.md` y `contrato-v1.json`). Aquí no se abre
//! ninguna conexión: quien la abre implementa `Http`, y así se prueba sin red.
//!
//! Regla de compatibilidad: un campo desconocido en una respuesta se ignora y uno
//! que falte y no sea indispensable toma un valor razonable. El servidor puede ser
//! más nuevo que la app.

use crate::sheet::SheetPage;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Límite de Vendix para la clave de una impresora.
const KEY_MAX: usize = 200;
const UNLINKED: &str = "VENDIX_PRINT_AGENT_UNAUTHORIZED_001";
/// Ruta de los avisos en vivo.
pub const STREAM: &str = "/print-agent/v1/stream";

pub struct Request<'a> {
    pub method: &'static str,
    /// Desde la raíz de la API, por ejemplo `/print-agent/v1/pair`.
    pub path: &'a str,
    pub token: Option<&'a str>,
    pub body: Option<String>,
}

pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

pub trait Http {
    /// `Err`: no hubo respuesta, así que no se sabe si la petición llegó.
    fn send(&self, request: &Request) -> Result<Response, String>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Trouble {
    /// Sin internet o Vendix no está disponible: se vuelve a intentar.
    Offline(String),
    /// Vendix ya no reconoce este equipo.
    Unlinked,
    /// Vendix entendió y dijo que no: repetir lo mismo no sirve.
    Rejected(String),
}

/// Quién es este equipo.
#[derive(Clone, Debug, Default)]
pub struct Me {
    pub installation_id: String,
    pub name: String,
    pub app_version: String,
    pub os_version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Link {
    pub token: String,
    pub agent_id: i64,
    pub name: String,
    #[serde(default)]
    pub store_name: String,
    #[serde(default)]
    pub heartbeat_seconds: u64,
}

/// Impresora que ve este equipo.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Reported {
    pub key: String,
    pub name: String,
    pub connection: &'static str,
    pub paper_width_mm: u32,
    pub is_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_message: Option<String>,
}

/// La misma impresora, como la tienda la configuró en Vendix.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Configured {
    pub printer_key: String,
    pub name: String,
    pub paper_width_mm: u32,
    #[serde(default = "yes")]
    pub is_active: bool,
    /// Resolución elegida en Vendix; sin ella decide la app.
    #[serde(default)]
    pub dpi: Option<u32>,
}

/// Una hoja para imprimir. `claim_id` identifica esta entrega: al reintentar
/// llega el mismo `id` con otro `claim_id`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Sheet {
    pub id: i64,
    pub claim_id: String,
    pub printer_key: String,
    #[serde(default)]
    pub title: String,
    pub html: String,
    #[serde(default = "one")]
    pub copies: u32,
    #[serde(default = "eighty")]
    pub paper_width_mm: u32,
    /// Resolución elegida en Vendix; sin ella decide la app.
    #[serde(default)]
    pub dpi: Option<u32>,
    /// Carta, media carta o A4. En un rollo no viene.
    #[serde(default)]
    pub page: Option<SheetPage>,
}

impl Sheet {
    /// Con este nombre se reconoce en la cola de Windows, sin datos del cliente.
    pub fn document(&self) -> String {
        format!("Vendix Print {}-{:.8}", self.id, self.claim_id)
    }
}

/// Qué pasó con una hoja.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "tipo", content = "detalle", rename_all = "lowercase")]
pub enum Outcome {
    Impreso,
    /// Seguro que no salió.
    Fallo(String),
    /// Pudo salir: lo decide una persona mirando el papel.
    Duda(String),
}

fn yes() -> bool {
    true
}
fn one() -> u32 {
    1
}
fn eighty() -> u32 {
    80
}

/// Vendix rechaza textos más largos que su límite.
fn cut(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn read(r: &Response) -> Result<Value, Trouble> {
    let body: Value = serde_json::from_slice(&r.body).unwrap_or(Value::Null);
    let code = body["error_code"].as_str().unwrap_or_default();
    match r.status {
        200..=299 => body
            .get("data")
            .cloned()
            // Por ejemplo, la página de ingreso de un wifi público.
            .ok_or_else(|| Trouble::Offline("La respuesta no es de Vendix. Revisa la conexión a internet.".into())),
        // Un 401 sin este código puede venir de un proxy: no borra el vínculo.
        401 if code == UNLINKED => Err(Trouble::Unlinked),
        400 | 404 | 409 | 410 | 422 if !code.is_empty() || body["success"] == json!(false) => {
            let text = body["message"].as_str().unwrap_or("Vendix rechazó la petición.");
            Err(Trouble::Rejected(text.to_owned()))
        }
        429 => Err(Trouble::Offline("Demasiados intentos. Espera un minuto.".into())),
        s => Err(Trouble::Offline(format!(
            "Vendix no está disponible ahora (respuesta {s})."
        ))),
    }
}

fn parse<T: serde::de::DeserializeOwned>(v: Value) -> Result<T, Trouble> {
    serde_json::from_value(v)
        .map_err(|_| Trouble::Offline("Vendix respondió algo que esta versión no entiende.".into()))
}

pub struct Api<H> {
    pub http: H,
}

impl<H: Http> Api<H> {
    fn call(
        &self,
        method: &'static str,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> Result<Value, Trouble> {
        let path = format!("/print-agent/v1{path}");
        let request = Request {
            method,
            path: &path,
            token,
            body: body.map(|b| b.to_string()),
        };
        read(&self.http.send(&request).map_err(Trouble::Offline)?)
    }

    pub fn pair(&self, code: &str, me: &Me) -> Result<Link, Trouble> {
        let body = json!({
            "code": cut(code.trim(), 20),
            "installation_id": me.installation_id,
            "name": cut(&me.name, 100),
            "app_version": cut(&me.app_version, 40),
            "os_version": cut(&me.os_version, 80),
        });
        parse(self.call("POST", "/pair", None, Some(body))?)
    }

    /// Devuelve cada cuántos segundos reportarse.
    pub fn heartbeat(&self, token: &str, me: &Me) -> Result<u64, Trouble> {
        let body = json!({ "app_version": cut(&me.app_version, 40), "os_version": cut(&me.os_version, 80) });
        let data = self.call("POST", "/heartbeat", Some(token), Some(body))?;
        Ok(data["heartbeat_seconds"].as_u64().unwrap_or(0))
    }

    pub fn printers(&self, token: &str) -> Result<Vec<Configured>, Trouble> {
        parse(self.call("GET", "/printers", Some(token), None)?)
    }

    /// Envía la lista completa y recibe cómo quedó en Vendix.
    pub fn sync(&self, token: &str, printers: &[Reported]) -> Result<Vec<Configured>, Trouble> {
        let list: Vec<Reported> = printers
            .iter()
            // La clave no se puede recortar, y una sola larga haría rechazar toda la lista.
            .filter(|p| p.key.chars().count() <= KEY_MAX)
            .take(50)
            .map(|p| Reported {
                name: cut(&p.name, 120),
                status_message: p.status_message.as_deref().map(|s| cut(s, 255)),
                ..p.clone()
            })
            .collect();
        parse(self.call("PUT", "/printers", Some(token), Some(json!({ "printers": list })))?)
    }

    /// Cuántas hojas entregó Vendix y las que esta versión entiende.
    pub fn claim(&self, token: &str, limit: usize) -> Result<(usize, Vec<Sheet>), Trouble> {
        let data = self.call("POST", "/jobs/claim", Some(token), Some(json!({ "limit": limit })))?;
        let list: Vec<Value> = parse(data)?;
        // Una hoja rara no deja sin imprimir a las demás.
        let sheets = list.iter().filter_map(|v| Sheet::deserialize(v).ok()).collect();
        Ok((list.len(), sheets))
    }

    pub fn start(&self, token: &str, id: i64, claim: &str) -> Result<bool, Trouble> {
        let path = format!("/jobs/{id}/start");
        let data = self.call("POST", &path, Some(token), Some(json!({ "claim_id": claim })))?;
        Ok(data["can_print"] == json!(true))
    }

    pub fn result(&self, token: &str, id: i64, claim: &str, outcome: &Outcome) -> Result<(), Trouble> {
        let mut body = json!({ "claim_id": claim });
        let (result, text) = match outcome {
            Outcome::Impreso => ("printed", None),
            Outcome::Fallo(t) => ("failed", Some(t)),
            Outcome::Duda(t) => ("unknown", Some(t)),
        };
        body["result"] = json!(result);
        if let Some(t) = text {
            body["error_message"] = json!(cut(t, 500));
        }
        self.call("POST", &format!("/jobs/{id}/result"), Some(token), Some(body))
            .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const CONTRACT: &str = include_str!("../../../contrato-v1.json");
    const CLAIM: &str = "3f0e8c1a-5b7d-4c2e-9a61-0d4f7b8e2c13";

    /// Contesta con el contrato y guarda lo que se le pidió.
    #[derive(Default)]
    struct Recorder {
        seen: RefCell<Vec<(String, Option<String>, Value)>>,
        answer: RefCell<Value>,
    }

    impl Http for Recorder {
        fn send(&self, r: &Request) -> Result<Response, String> {
            let body = r
                .body
                .as_deref()
                .map_or(Value::Null, |b| serde_json::from_str(b).unwrap());
            let what = format!("{} {}", r.method, r.path);
            self.seen.borrow_mut().push((what, r.token.map(str::to_owned), body));
            // Como un servidor más nuevo: con campos que esta versión no conoce.
            let body = json!({ "success": true, "data": *self.answer.borrow(), "novedad": 1 });
            Ok(Response {
                status: 200,
                body: body.to_string().into_bytes(),
            })
        }
    }

    fn me() -> Me {
        Me {
            installation_id: "0123ABCD-4567-89EF-0123-456789ABCDEF".into(),
            name: "PC-CAJA".into(),
            app_version: "1.0.0".into(),
            os_version: "Windows 11 Pro 25H2 (compilación 26200)".into(),
        }
    }

    fn answer(status: u16, body: &str) -> Result<Value, Trouble> {
        read(&Response {
            status,
            body: body.as_bytes().to_vec(),
        })
    }

    #[test]
    fn a_printer_vendix_would_reject_does_not_hide_the_others() {
        let api = Api {
            http: Recorder::default(),
        };
        *api.http.answer.borrow_mut() = json!([]);
        let printer = |key: String| Reported {
            name: key.clone(),
            key,
            connection: "windows",
            paper_width_mm: 80,
            is_available: true,
            status_message: None,
        };
        api.sync("t", &[printer("ñ".repeat(201)), printer("ñ".repeat(200))])
            .unwrap();
        let (_, _, body) = api.http.seen.borrow_mut().pop().unwrap();
        assert_eq!(body["printers"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn sends_and_reads_exactly_the_v1_contract() {
        let c: Value = serde_json::from_str(CONTRACT).unwrap();
        let api = Api {
            http: Recorder::default(),
        };
        let reply = |name: &str| *api.http.answer.borrow_mut() = c["respuestas"][name].clone();
        let last = |what: &str, token: Option<&str>, body: &Value| {
            let seen = api.http.seen.borrow_mut().pop().unwrap();
            assert_eq!(seen, (what.to_owned(), token.map(str::to_owned), body.clone()));
        };
        let asked = &c["peticiones"];

        reply("pair");
        let link = api.pair(" ABCD-2345 ", &me()).unwrap();
        assert_eq!((link.agent_id, link.heartbeat_seconds), (7, 45));
        assert_eq!(link.store_name, "Cafetería El Ñandú");
        last("POST /print-agent/v1/pair", None, &asked["pair"]);

        reply("heartbeat");
        assert_eq!(api.heartbeat("t", &me()), Ok(45));
        last("POST /print-agent/v1/heartbeat", Some("t"), &asked["heartbeat"]);

        reply("printers");
        let printers = [
            Reported {
                key: "EPSON TM-T20III".into(),
                name: "EPSON TM-T20III".into(),
                connection: "windows",
                paper_width_mm: 80,
                is_available: true,
                status_message: None,
            },
            Reported {
                key: "192.168.1.50:9100".into(),
                name: "Red 192.168.1.50:9100".into(),
                connection: "network",
                paper_width_mm: 58,
                is_available: false,
                status_message: Some("Sin papel".into()),
            },
        ];
        assert_eq!(api.sync("t", &printers).unwrap()[0].name, "Caja principal");
        last("PUT /print-agent/v1/printers", Some("t"), &asked["printers"]);
        assert!(api.printers("t").unwrap()[0].is_active);
        last("GET /print-agent/v1/printers", Some("t"), &Value::Null);

        reply("claim");
        let (count, sheets) = api.claim("t", 3).unwrap();
        assert_eq!((count, sheets[0].copies, sheets[0].claim_id.as_str()), (1, 2, CLAIM));
        last("POST /print-agent/v1/jobs/claim", Some("t"), &asked["claim"]);

        reply("start");
        assert_eq!(api.start("t", 31, CLAIM), Ok(true));
        last("POST /print-agent/v1/jobs/31/start", Some("t"), &asked["start"]);

        reply("result");
        for (i, outcome) in [
            Outcome::Impreso,
            Outcome::Fallo("No se envió: sin papel.".into()),
            Outcome::Duda("Mira si salió algo en el papel.".into()),
        ]
        .iter()
        .enumerate()
        {
            api.result("t", 31, CLAIM, outcome).unwrap();
            last("POST /print-agent/v1/jobs/31/result", Some("t"), &asked["result"][i]);
        }

        let gone = &c["error_desvinculado"];
        let status = gone["status"].as_u64().unwrap() as u16;
        assert_eq!(answer(status, &gone.to_string()), Err(Trouble::Unlinked));
    }

    #[test]
    fn reads_the_resolution_chosen_in_vendix_and_works_without_it() {
        let c: Value = serde_json::from_str(include_str!("../../../contrato-v1-resolucion.json")).unwrap();
        let api = Api {
            http: Recorder::default(),
        };
        *api.http.answer.borrow_mut() = c["respuestas"]["printers"].clone();
        let dpi: Vec<_> = api.printers("t").unwrap().iter().map(|p| p.dpi).collect();
        assert_eq!(dpi, [Some(180), None]);
        *api.http.answer.borrow_mut() = c["respuestas"]["claim"].clone();
        let dpi: Vec<_> = api.claim("t", 3).unwrap().1.iter().map(|s| s.dpi).collect();
        assert_eq!(dpi, [Some(180), None]);
        // Un Vendix anterior no manda el campo.
        let old: Value = serde_json::from_str(CONTRACT).unwrap();
        *api.http.answer.borrow_mut() = old["respuestas"]["claim"].clone();
        assert_eq!(api.claim("t", 3).unwrap().1[0].dpi, None);
    }

    #[test]
    fn reads_the_page_of_a_sheet_and_none_for_a_roll() {
        let c: Value = serde_json::from_str(include_str!("../../../contrato-v1-hojas.json")).unwrap();
        let api = Api {
            http: Recorder::default(),
        };
        *api.http.answer.borrow_mut() = c["respuestas"]["claim"].clone();
        let sheets = api.claim("t", 3).unwrap().1;
        let page = sheets[0].page.unwrap();
        assert_eq!((page.width_mm, page.height_mm, page.margins.top), (215.9, 279.4, 18.0));
        assert_eq!(sheets[1].page, None);
        // Un Vendix anterior no manda el campo.
        let old: Value = serde_json::from_str(CONTRACT).unwrap();
        *api.http.answer.borrow_mut() = old["respuestas"]["claim"].clone();
        assert_eq!(api.claim("t", 3).unwrap().1[0].page, None);
    }

    #[test]
    fn a_strange_sheet_does_not_stop_the_others() {
        let api = Api {
            http: Recorder::default(),
        };
        *api.http.answer.borrow_mut() = json!([
            { "id": 1, "claim_id": "a", "printer_key": "x", "html": null },
            { "id": 2, "claim_id": "b", "printer_key": "x", "html": "<p>2</p>" },
        ]);
        let (count, sheets) = api.claim("t", 3).unwrap();
        assert_eq!((count, sheets.len(), sheets[0].id), (2, 1, 2));
        assert_eq!((sheets[0].copies, sheets[0].paper_width_mm), (1, 80));
    }

    #[test]
    fn only_vendix_can_unlink_and_only_vendix_can_reject() {
        assert!(matches!(answer(401, "<html>proxy</html>"), Err(Trouble::Offline(_))));
        assert!(matches!(answer(200, "<html>wifi</html>"), Err(Trouble::Offline(_))));
        assert!(matches!(answer(404, "nginx"), Err(Trouble::Offline(_))));
        assert!(matches!(
            answer(503, r#"{"success":false,"error_code":"SYS_BUSY_001"}"#),
            Err(Trouble::Offline(_))
        ));
        let no = answer(
            400,
            r#"{"success":false,"error_code":"X","message":"El código venció."}"#,
        );
        assert_eq!(no, Err(Trouble::Rejected("El código venció.".into())));
    }
}
