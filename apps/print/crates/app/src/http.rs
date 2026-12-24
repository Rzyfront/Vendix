//! Conexión con Vendix por WinHTTP, la pieza de red de Windows: usa el proxy y los
//! certificados del equipo y no agrega nada al `.exe`.

use std::ffi::c_void;
use std::time::Duration;
use vendix_print_core::api::{Http, Request, Response, STREAM};
use vendix_print_core::server::Server;
use vendix_print_core::sse::Reader;
use windows::Win32::Networking::WinHttp::{
    WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_DISABLE_COOKIES, WINHTTP_DISABLE_REDIRECTS, WINHTTP_FLAG_SECURE,
    WINHTTP_OPEN_REQUEST_FLAGS, WINHTTP_OPTION_DISABLE_FEATURE, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable,
    WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetOption,
    WinHttpSetTimeouts,
};
use windows::core::{HSTRING, PCWSTR};

const CONNECT: Duration = Duration::from_secs(10);
const ANSWER: Duration = Duration::from_secs(25);
/// Vendix manda un latido cada 25 s: si faltan dos, la conexión está muerta.
const SILENCE: Duration = Duration::from_secs(60);

struct Handle(*mut c_void);

// SAFETY: WinHTTP permite usar sus identificadores desde cualquier hilo.
unsafe impl Send for Handle {}

impl Handle {
    fn new(raw: *mut c_void) -> Result<Self, String> {
        if raw.is_null() {
            Err(explain(&windows::core::Error::from_thread()))
        } else {
            Ok(Self(raw))
        }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        let _ = unsafe { WinHttpCloseHandle(self.0) };
    }
}

fn explain(e: &windows::core::Error) -> String {
    let code = e.code().0 & 0xFFFF;
    match code {
        12002 => "Vendix no respondió a tiempo.".into(),
        12007 | 12029 => "No hay internet o no se encuentra a Vendix.".into(),
        12030 | 12152 => "Se cortó la conexión con Vendix.".into(),
        12175 => "Falló la conexión segura. Revisa la fecha y la hora de este equipo.".into(),
        _ => format!("Falló la conexión con Vendix (código {code})."),
    }
}

/// Petición con respuesta. Los campos se cierran en este orden.
struct Exchange {
    request: Handle,
    _connection: Handle,
    status: u16,
}

impl Exchange {
    /// Lo que haya llegado; vacío al terminar.
    fn read(&self) -> Result<Vec<u8>, String> {
        unsafe {
            let mut ready = 0;
            WinHttpQueryDataAvailable(self.request.0, &mut ready).map_err(|e| explain(&e))?;
            let mut bytes = vec![0_u8; ready as usize];
            let mut got = 0;
            if ready > 0 {
                WinHttpReadData(self.request.0, bytes.as_mut_ptr().cast(), ready, &mut got).map_err(|e| explain(&e))?;
            }
            bytes.truncate(got as usize);
            Ok(bytes)
        }
    }
}

pub struct Client {
    server: Server,
    session: Handle,
}

impl Client {
    pub fn new(server: Server) -> Result<Self, String> {
        let agent = HSTRING::from(concat!("VendixPrint/", env!("CARGO_PKG_VERSION"), " (Windows)"));
        let session = unsafe {
            WinHttpOpen(
                &agent,
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                PCWSTR::null(),
                PCWSTR::null(),
                0,
            )
        };
        Ok(Self {
            server,
            session: Handle::new(session)?,
        })
    }

    fn open(&self, r: &Request, answer: Duration) -> Result<Exchange, String> {
        let ms = |d: Duration| d.as_millis() as i32;
        let mut headers = String::from("Accept: application/json, text/event-stream\r\n");
        if r.body.is_some() {
            headers.push_str("Content-Type: application/json; charset=utf-8\r\n");
        }
        if let Some(token) = r.token {
            headers.push_str(&format!("Authorization: Bearer {token}\r\n"));
        }
        let headers: Vec<u16> = headers.encode_utf16().collect();
        let body = r.body.as_deref().unwrap_or_default().as_bytes();
        let path = HSTRING::from(format!("{}{}", self.server.base, r.path));
        let secure = if self.server.secure {
            WINHTTP_FLAG_SECURE
        } else {
            WINHTTP_OPEN_REQUEST_FLAGS(0)
        };
        let fail = |e: windows::core::Error| explain(&e);
        unsafe {
            let connection = Handle::new(WinHttpConnect(
                self.session.0,
                &HSTRING::from(&self.server.host),
                self.server.port,
                0,
            ))?;
            let request = Handle::new(WinHttpOpenRequest(
                connection.0,
                &HSTRING::from(r.method),
                &path,
                PCWSTR::null(),
                PCWSTR::null(),
                std::ptr::null(),
                secure,
            ))?;
            // Sin redirecciones: el token no debe viajar a otra dirección.
            let off = (WINHTTP_DISABLE_REDIRECTS | WINHTTP_DISABLE_COOKIES).to_ne_bytes();
            WinHttpSetOption(Some(request.0.cast_const()), WINHTTP_OPTION_DISABLE_FEATURE, Some(&off)).map_err(fail)?;
            WinHttpSetTimeouts(request.0, ms(CONNECT), ms(CONNECT), ms(ANSWER), ms(answer)).map_err(fail)?;
            WinHttpSendRequest(
                request.0,
                Some(&headers),
                (!body.is_empty()).then(|| body.as_ptr().cast()),
                body.len() as u32,
                body.len() as u32,
                0,
            )
            .map_err(fail)?;
            WinHttpReceiveResponse(request.0, std::ptr::null_mut()).map_err(fail)?;
            let mut status = 0_u32;
            let mut size = size_of::<u32>() as u32;
            WinHttpQueryHeaders(
                request.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                PCWSTR::null(),
                Some((&raw mut status).cast()),
                &mut size,
                std::ptr::null_mut(),
            )
            .map_err(fail)?;
            Ok(Exchange {
                request,
                _connection: connection,
                status: status as u16,
            })
        }
    }

    /// Escucha los avisos en vivo hasta que se corte la conexión o `on` diga que no
    /// siga. Devuelve si alcanzó a conectar.
    pub fn listen(&self, token: &str, mut on: impl FnMut(&str) -> bool) -> bool {
        let request = Request {
            method: "GET",
            path: STREAM,
            token: Some(token),
            body: None,
        };
        let Ok(x) = self.open(&request, SILENCE) else {
            return false;
        };
        if x.status != 200 {
            return false;
        }
        let mut reader = Reader::default();
        while let Ok(bytes) = x.read() {
            if bytes.is_empty() || !reader.push(&bytes).iter().all(|kind| on(kind)) {
                break;
            }
        }
        true
    }
}

impl Http for Client {
    fn send(&self, request: &Request) -> Result<Response, String> {
        let x = self.open(request, ANSWER)?;
        let mut body = Vec::new();
        loop {
            let part = x.read()?;
            if part.is_empty() {
                break;
            }
            body.extend(part);
        }
        Ok(Response { status: x.status, body })
    }
}
