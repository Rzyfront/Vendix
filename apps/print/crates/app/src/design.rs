//! Vía «Diseño de Vendix»: un WebView2 sin ventana imprime el HTML en silencio.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, TryRecvError, channel};
use std::time::{Duration, Instant};
use vendix_print_core::html::{file_url, height_mm};
use vendix_print_core::job::Fault;
use vendix_print_core::mono::Mono;
use vendix_print_core::sheet::{Margins, Placed, Plan};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_PRINT_MEDIA_SIZE_CUSTOM, COREWEBVIEW2_PRINT_MEDIA_SIZE_DEFAULT,
    COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE, COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT, COREWEBVIEW2_PRINT_STATUS,
    COREWEBVIEW2_PRINT_STATUS_PRINTER_UNAVAILABLE, COREWEBVIEW2_PRINT_STATUS_SUCCEEDED,
    CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2, ICoreWebView2_16, ICoreWebView2Controller,
    ICoreWebView2Environment, ICoreWebView2Environment6, ICoreWebView2PrintSettings, ICoreWebView2PrintSettings2,
};
use webview2_com::{
    CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    ExecuteScriptCompletedHandler, NavigationCompletedEventHandler, PrintCompletedHandler,
    PrintToPdfStreamCompletedHandler,
};
use windows::Data::Pdf::{PdfDocument, PdfPageRenderOptions};
use windows::Storage::Streams::{DataReader, DataWriter, InMemoryRandomAccessStream};
use windows::Win32::Foundation::{E_INVALIDARG, RECT};
use windows::Win32::System::Com::IStream;
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, HWND_MESSAGE, MSG, MsgWaitForMultipleObjects, PM_REMOVE, PeekMessageW, QS_ALLINPUT,
    TranslateMessage,
};
use windows::core::{HSTRING, Interface, PCWSTR};

const LIMIT: Duration = Duration::from_secs(45);
/// Un documento de muchas páginas tarda más en pasar al controlador que un tiquete.
const PAGES: Duration = Duration::from_secs(120);
/// Un logo que no baja no puede dejar a la cocina sin comanda: pasado esto se
/// imprime con lo que haya cargado.
const LOAD: Duration = Duration::from_secs(12);
/// `NavigateToString` acepta 2 MB; cada letra ocupa dos bytes.
const INLINE: usize = 900_000;
const MM_PER_INCH: f64 = 25.4;

fn explain(e: windows::core::Error) -> String {
    format!("WebView2: {} ({:#010x})", e.message(), e.code().0)
}

/// Atiende lo pendiente de WebView2, que responde por mensajes de este hilo.
pub fn pump(wait: Duration) {
    unsafe {
        MsgWaitForMultipleObjects(None, false, wait.as_millis() as u32, QS_ALLINPUT);
        let mut m = MSG::default();
        while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
            let _ = TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    }
}

fn wait<T>(rx: &Receiver<T>, step: &str) -> Result<T, String> {
    wait_for(rx, step, LIMIT)
}

fn wait_for<T>(rx: &Receiver<T>, step: &str, limit: Duration) -> Result<T, String> {
    let start = Instant::now();
    loop {
        match rx.try_recv() {
            Ok(v) => return Ok(v),
            Err(TryRecvError::Disconnected) => return Err(format!("WebView2 se cerró al {step}")),
            Err(TryRecvError::Empty) if start.elapsed() > limit => {
                return Err(format!("WebView2 no respondió al {step}"));
            }
            Err(TryRecvError::Empty) => pump(Duration::from_millis(20)),
        }
    }
}

pub struct Engine {
    env: ICoreWebView2Environment,
    controller: ICoreWebView2Controller,
    view: ICoreWebView2,
    /// Para una hoja demasiado grande para pasarla de memoria.
    file: PathBuf,
}

/// Página ya cargada y medida, lista para imprimir.
#[derive(Clone, Copy)]
pub struct Page {
    pub width_mm: f64,
    pub height_mm: f64,
    /// Lo que ocupa el contenido, que puede ser menos.
    pub content_mm: f64,
}

/// Lo que se le pide a WebView2: papel vertical, orientación y bordes.
#[derive(Clone, Copy)]
struct Format {
    width_mm: f64,
    height_mm: f64,
    landscape: bool,
    margins: Margins,
}

impl From<Page> for Format {
    /// Un tiquete trae sus bordes en el diseño.
    fn from(p: Page) -> Self {
        Self {
            width_mm: p.width_mm,
            height_mm: p.height_mm,
            landscape: false,
            margins: Margins::default(),
        }
    }
}

impl From<Placed> for Format {
    fn from(p: Placed) -> Self {
        Self {
            width_mm: p.short_mm,
            height_mm: p.long_mm,
            landscape: p.landscape,
            margins: p.margins,
        }
    }
}

/// Qué hizo el controlador con el papel a la medida.
pub enum Printed {
    Fitted,
    OwnPaper,
    /// Lo rechazó y no se imprimió nada.
    Refused,
}

impl Engine {
    pub fn start(data: &Path) -> Result<Self, String> {
        let (tx, rx) = channel();
        let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |result, env| {
            let _ = tx.send(result.map(|()| env));
            Ok(())
        }));
        let folder = HSTRING::from(data.as_os_str());
        unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &folder, None, &handler) }
            .map_err(explain)?;
        let env = wait(&rx, "abrir")?.map_err(explain)?.ok_or("WebView2 no abrió")?;

        let (tx, rx) = channel();
        let handler = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |result, controller| {
            let _ = tx.send(result.map(|()| controller));
            Ok(())
        }));
        // HWND_MESSAGE: documentado por Microsoft para un WebView que nunca se ve.
        unsafe { env.CreateCoreWebView2Controller(HWND_MESSAGE, &handler) }.map_err(explain)?;
        let controller = wait(&rx, "abrir")?.map_err(explain)?.ok_or("WebView2 no abrió")?;
        unsafe {
            controller
                .SetBounds(RECT {
                    left: 0,
                    top: 0,
                    right: 800,
                    bottom: 1200,
                })
                .map_err(explain)?;
        }
        let view = unsafe { controller.CoreWebView2() }.map_err(explain)?;
        unsafe {
            // La hoja viene de Vendix, pero es un papel: no ejecuta nada. Lo que
            // mide y ajusta la app sí funciona con esto apagado.
            let s = view.Settings().map_err(explain)?;
            s.SetIsScriptEnabled(false).map_err(explain)?;
            s.SetIsWebMessageEnabled(false).map_err(explain)?;
            s.SetAreDefaultScriptDialogsEnabled(false).map_err(explain)?;
        }
        Ok(Self {
            env,
            controller,
            view,
            file: data.join("hoja.html"),
        })
    }

    /// `measure` es el JS que prepara la página y devuelve su alto en píxeles CSS.
    pub fn load(&self, html: &str, width_mm: f64, measure: &str) -> Result<Page, String> {
        let (tx, rx) = channel();
        let handler = NavigationCompletedEventHandler::create(Box::new(move |_, _| {
            let _ = tx.send(());
            Ok(())
        }));
        let mut token = 0;
        unsafe {
            self.view
                .add_NavigationCompleted(&handler, &mut token)
                .map_err(explain)?;
            let opened = if html.len() < INLINE {
                self.view.NavigateToString(&HSTRING::from(html)).map_err(explain)
            } else {
                let url = HSTRING::from(file_url(&self.file.to_string_lossy()));
                std::fs::write(&self.file, html)
                    .map_err(|e| format!("No se pudo preparar la hoja: {e}"))
                    .and_then(|()| self.view.Navigate(&url).map_err(explain))
            };
            if opened.is_ok() && wait_for(&rx, "cargar el documento", LOAD).is_err() {
                let _ = self.view.Stop();
                let _ = wait_for(&rx, "cargar el documento", Duration::from_secs(2));
            }
            let _ = self.view.remove_NavigationCompleted(token);
            let _ = std::fs::remove_file(&self.file);
            opened?;
        }

        let (tx, rx) = channel();
        let handler = ExecuteScriptCompletedHandler::create(Box::new(move |result, value| {
            let _ = tx.send(result.map(|()| value));
            Ok(())
        }));
        unsafe { self.view.ExecuteScript(&HSTRING::from(measure), &handler) }.map_err(explain)?;
        let px: f64 = wait(&rx, "medir el documento")?
            .map_err(explain)?
            .parse()
            .map_err(|_| "WebView2 no midió el documento".to_owned())?;
        // Holgura para que el redondeo no abra una segunda página.
        let content_mm = height_mm(px) + 2.0;
        Ok(Page {
            width_mm,
            content_mm,
            // Nunca más baja que ancha: algunos controladores la girarían.
            height_mm: content_mm.max(width_mm + 1.0),
        })
    }

    fn settings(&self, f: Format) -> windows::core::Result<ICoreWebView2PrintSettings> {
        unsafe {
            let s = self.env.cast::<ICoreWebView2Environment6>()?.CreatePrintSettings()?;
            s.SetOrientation(if f.landscape {
                COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE
            } else {
                COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT
            })?;
            s.SetPageWidth(f.width_mm / MM_PER_INCH)?;
            s.SetPageHeight(f.height_mm / MM_PER_INCH)?;
            s.SetMarginTop(f.margins.top / MM_PER_INCH)?;
            s.SetMarginBottom(f.margins.bottom / MM_PER_INCH)?;
            s.SetMarginLeft(f.margins.left / MM_PER_INCH)?;
            s.SetMarginRight(f.margins.right / MM_PER_INCH)?;
            s.SetShouldPrintBackgrounds(true)?;
            s.SetShouldPrintHeaderAndFooter(false)?;
            Ok(s)
        }
    }

    fn print_once(
        &self,
        printer: &str,
        format: Format,
        custom: bool,
        limit: Duration,
    ) -> Result<windows::core::Result<COREWEBVIEW2_PRINT_STATUS>, Fault> {
        let (tx, rx) = channel();
        let handler = PrintCompletedHandler::create(Box::new(move |result, status| {
            let _ = tx.send(result.map(|()| status));
            Ok(())
        }));
        let started = (|| unsafe {
            let s = self.settings(format)?;
            let s2 = s.cast::<ICoreWebView2PrintSettings2>()?;
            s2.SetPrinterName(&HSTRING::from(printer))?;
            s2.SetMediaSize(if custom {
                COREWEBVIEW2_PRINT_MEDIA_SIZE_CUSTOM
            } else {
                COREWEBVIEW2_PRINT_MEDIA_SIZE_DEFAULT
            })?;
            self.view.cast::<ICoreWebView2_16>()?.Print(&s, &handler)
        })();
        match started {
            Err(e) => Ok(Err(e)),
            // Ya se entregó: si no contesta, no se sabe si salió y no se repite solo.
            Ok(()) => wait_for(&rx, "imprimir", limit)
                .map_err(|e| Fault::doubtful(format!("{e}. Mira si salió algo en el papel antes de repetir."))),
        }
    }

    /// `custom`: con papel a la medida; si no, con el que el controlador tiene puesto.
    /// `own`: si rechaza la medida, la página para usar el papel suyo.
    pub fn print(&self, printer: &str, page: Page, mut custom: bool, own: Option<Page>) -> Result<Printed, Fault> {
        let mut result = self.print_once(printer, page.into(), custom, LIMIT)?;
        // Solo se reintenta cuando rechazó los ajustes: en ese caso no imprimió nada.
        if custom && matches!(&result, Err(e) if e.code() == E_INVALIDARG) {
            let Some(own) = own else { return Ok(Printed::Refused) };
            custom = false;
            result = self.print_once(printer, own.into(), custom, LIMIT)?;
        }
        check(result)?;
        Ok(if custom { Printed::Fitted } else { Printed::OwnPaper })
    }

    /// Una copia de una hoja ya cargada con los bordes de `plan.first`. `Some`: el
    /// controlador rechazó la medida, no salió nada y hay que cargarla para ese papel.
    /// `left` es lo que le queda a todo el documento.
    pub fn print_sheet(&self, printer: &str, plan: &Plan, left: Duration) -> Result<Option<Placed>, Fault> {
        let first = plan.first;
        let result = self.print_once(printer, first.into(), !first.own_paper, PAGES.min(left))?;
        if matches!(&result, Err(e) if e.code() == E_INVALIDARG) && plan.fallback.is_some() {
            return Ok(plan.fallback);
        }
        check(result).map(|()| None)
    }

    pub fn pdf(&self, page: Page) -> Result<Vec<u8>, String> {
        let (tx, rx) = channel();
        let handler = PrintToPdfStreamCompletedHandler::create(Box::new(move |result, stream| {
            let _ = tx.send(result.and_then(|()| stream.as_ref().map(read_all).transpose()));
            Ok(())
        }));
        unsafe {
            let s = self.settings(page.into()).map_err(explain)?;
            self.view
                .cast::<ICoreWebView2_16>()
                .and_then(|v| v.PrintToPdfStream(&s, &handler))
                .map_err(explain)?;
        }
        wait(&rx, "dibujar el documento")?
            .map_err(explain)?
            .ok_or_else(|| "WebView2 no dibujó el documento".into())
    }
}

fn check(result: windows::core::Result<COREWEBVIEW2_PRINT_STATUS>) -> Result<(), Fault> {
    match result.map_err(explain)? {
        COREWEBVIEW2_PRINT_STATUS_SUCCEEDED => Ok(()),
        COREWEBVIEW2_PRINT_STATUS_PRINTER_UNAVAILABLE => {
            Err("La impresora no está disponible: apagada, desconectada o con error en Windows.".into())
        }
        _ => Err(Fault::doubtful(
            "Windows reportó un error al imprimir. Mira si salió algo en el papel antes de repetir.",
        )),
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        let _ = unsafe { self.controller.Close() };
    }
}

fn read_all(stream: &IStream) -> windows::core::Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut chunk = [0_u8; 16 * 1024];
    loop {
        let mut n = 0;
        unsafe { stream.Read(chunk.as_mut_ptr().cast(), chunk.len() as u32, Some(&mut n)) }.ok()?;
        if n == 0 {
            return Ok(out);
        }
        out.extend_from_slice(&chunk[..n as usize]);
    }
}

/// Convierte el PDF a puntos del cabezal, para impresoras de red sin controlador.
pub fn rasterize(pdf: Vec<u8>, width_dots: u32) -> Result<Mono, String> {
    let pages = crate::system::on_worker(move || render_pages(&pdf, width_dots))?.map_err(explain)?;
    let mut all: Option<Mono> = None;
    for png in pages {
        let page = Mono::from_png(&png)?;
        match &mut all {
            Some(a) => a.append(&page),
            None => all = Some(page),
        }
    }
    all.map(Mono::trim_bottom)
        .ok_or_else(|| "El documento quedó vacío".into())
}

fn render_pages(pdf: &[u8], width_dots: u32) -> windows::core::Result<Vec<Vec<u8>>> {
    let input = InMemoryRandomAccessStream::new()?;
    let writer = DataWriter::CreateDataWriter(&input)?;
    writer.WriteBytes(pdf)?;
    writer.StoreAsync()?.join()?;
    writer.DetachStream()?;
    input.Seek(0)?;
    let doc = PdfDocument::LoadFromStreamAsync(&input)?.join()?;
    let mut out = Vec::new();
    for i in 0..doc.PageCount()? {
        let page = doc.GetPage(i)?;
        let options = PdfPageRenderOptions::new()?;
        options.SetDestinationWidth(width_dots)?;
        let image = InMemoryRandomAccessStream::new()?;
        page.RenderWithOptionsToStreamAsync(&image, &options)?.join()?;
        let size = image.Size()? as u32;
        let reader = DataReader::CreateDataReader(&image.GetInputStreamAt(0)?)?;
        reader.LoadAsync(size)?.join()?;
        let mut png = vec![0; size as usize];
        reader.ReadBytes(&mut png)?;
        out.push(png);
    }
    Ok(out)
}
