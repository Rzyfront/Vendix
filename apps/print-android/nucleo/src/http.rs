//! Conexión con Vendix por HTTPS.

use std::io::Read;
use std::time::Duration;
use ureq::http;
use ureq::tls::TlsConfig;
use ureq::{Agent, Body, Error};
use vendix_print_core::api::{Http, Request, Response, STREAM};
use vendix_print_core::link::Live;
use vendix_print_core::server::Server;
use vendix_print_core::sse::Reader;

const CONNECT: Duration = Duration::from_secs(10);
const ANSWER: Duration = Duration::from_secs(25);
/// Vendix manda un latido cada 25 s: si faltan dos, la conexión está muerta.
const SILENCE: Duration = Duration::from_secs(60);
/// Tres hojas con sus imágenes adentro.
const MAX_BODY: u64 = 64 * 1024 * 1024;

fn explain(e: &Error) -> String {
    match e {
        Error::Timeout(_) => "Vendix no respondió a tiempo.".into(),
        Error::HostNotFound | Error::ConnectionFailed => "No hay internet o no se encuentra a Vendix.".into(),
        Error::Io(_) => "Se cortó la conexión con Vendix.".into(),
        Error::Tls(_) | Error::Rustls(_) => {
            "Falló la conexión segura. Revisa la fecha y la hora de este equipo.".into()
        }
        other => format!("Falló la conexión con Vendix ({other})."),
    }
}

pub struct Client {
    server: Server,
    agent: Agent,
}

impl Client {
    pub fn new(server: Server) -> Self {
        let config = Agent::config_builder()
            .tls_config(TlsConfig::builder().build())
            .http_status_as_error(false)
            // Sin redirecciones: el token no debe viajar a otra dirección.
            .max_redirects(0)
            .max_redirects_will_error(false)
            .user_agent(concat!("VendixPrint/", env!("CARGO_PKG_VERSION"), " (Android)"))
            .timeout_connect(Some(CONNECT))
            .timeout_recv_response(Some(ANSWER))
            .timeout_per_write(Some(ANSWER))
            .timeout_per_read(Some(SILENCE))
            .build();
        Self {
            server,
            agent: config.into(),
        }
    }

    fn open(&self, r: &Request) -> Result<http::Response<Body>, String> {
        let s = &self.server;
        let scheme = if s.secure { "https" } else { "http" };
        let mut request = http::Request::builder()
            .method(r.method)
            .uri(format!("{scheme}://{}:{}{}{}", s.host, s.port, s.base, r.path))
            .header("Accept", "application/json, text/event-stream");
        if let Some(token) = r.token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        let bad = |e: http::Error| format!("Falló la conexión con Vendix ({e}).");
        match &r.body {
            Some(body) => {
                let request = request.header("Content-Type", "application/json; charset=utf-8");
                self.agent.run(request.body(body.as_str()).map_err(bad)?)
            }
            None => self.agent.run(request.body(()).map_err(bad)?),
        }
        .map_err(|e| explain(&e))
    }

    fn exchange(&self, r: &Request) -> Result<Response, String> {
        let mut x = self.open(r)?;
        let body = x
            .body_mut()
            .with_config()
            .limit(MAX_BODY)
            .read_to_vec()
            .map_err(|e| explain(&e))?;
        Ok(Response {
            status: x.status().as_u16(),
            body,
        })
    }
}

/// La misma lista como la entiende un Vendix anterior a esta app, que solo conoce
/// impresoras de Windows y de red. `None`: no hay nada que cambiar.
// Se puede quitar cuando el servidor con `contrato-v1-android.json` esté publicado.
fn for_older_server(r: &Request) -> Option<String> {
    if r.method != "PUT" || !r.path.ends_with("/printers") {
        return None;
    }
    let mut body: serde_json::Value = serde_json::from_str(r.body.as_deref()?).ok()?;
    let mut changed = false;
    for printer in body["printers"].as_array_mut()? {
        if printer["connection"] != "network" {
            printer["connection"] = "windows".into();
            changed = true;
        }
    }
    changed.then(|| body.to_string())
}

impl Http for Client {
    fn send(&self, r: &Request) -> Result<Response, String> {
        let answer = self.exchange(r)?;
        match for_older_server(r) {
            Some(body) if answer.status == 400 => self.exchange(&Request {
                method: r.method,
                path: r.path,
                token: r.token,
                body: Some(body),
            }),
            _ => Ok(answer),
        }
    }
}

impl Live for Client {
    fn listen(&self, token: &str, on: &mut dyn FnMut(&str) -> bool) -> bool {
        let request = Request {
            method: "GET",
            path: STREAM,
            token: Some(token),
            body: None,
        };
        let Ok(x) = self.open(&request) else { return false };
        if x.status() != 200 {
            return false;
        }
        let mut body = x.into_body().into_reader();
        let mut events = Reader::default();
        let mut bytes = [0_u8; 4096];
        while let Ok(n) = body.read(&mut bytes) {
            if n == 0 || !events.push(&bytes[..n]).iter().all(|kind| on(kind)) {
                break;
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_older_server_still_gets_the_printers() {
        let request = |body: &str| Request {
            method: "PUT",
            path: "/print-agent/v1/printers",
            token: None,
            body: Some(body.into()),
        };
        let body = r#"{"printers":[{"connection":"network"},{"connection":"bluetooth"},{"connection":"usb"}]}"#;
        let old = for_older_server(&request(body)).unwrap();
        assert_eq!(
            old,
            r#"{"printers":[{"connection":"network"},{"connection":"windows"},{"connection":"windows"}]}"#
        );
        assert_eq!(
            for_older_server(&request(r#"{"printers":[{"connection":"network"}]}"#)),
            None
        );
    }
}
