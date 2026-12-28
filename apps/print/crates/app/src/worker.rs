//! El único que imprime: un hilo que hace un trabajo a la vez, por cualquiera de
//! las dos vías. Cambiar de vía es cambiar `Job::via`, nada más.

use crate::design::{Engine, Page, Printed, pump, rasterize};
use crate::spooler::{self, WinPrinter};
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant, SystemTime};
use vendix_print_core::api::{Outcome, Sheet};
use vendix_print_core::job::{Fault, Job, Measures, Record, Target, Via};
use vendix_print_core::layout::{DriverPage, PageLayout, direct_layout, head, paper_layout, paper_warning};
use vendix_print_core::mono::Mono;
use vendix_print_core::paper::{Dpi, Head};
use vendix_print_core::route::{self, Height, Route, Way, speaks_escpos};
use vendix_print_core::sheet::{self, SheetPage};
use vendix_print_core::{escpos, html, net};
use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};

pub const LOGO: &[u8] = include_bytes!("../../../assets/logo-prueba.png");

/// WebView2 ocupa memoria y tarda en abrir: se cierra tras este rato sin imprimir.
const KEEP_ENGINE: Duration = Duration::from_secs(30 * 60);
const QUEUE_LIMIT: Duration = Duration::from_secs(12);
/// Si pasó más desde que Vendix dio permiso, el equipo estuvo suspendido y la
/// hoja ya no se espera: pregunta en vez de salir por sorpresa.
const STALE: Duration = Duration::from_secs(150);
const MAX_COPIES: u32 = 20;

/// Hoja de Vendix con todo lo que hace falta para imprimirla en este equipo.
pub struct SheetOrder {
    pub sheet: Sheet,
    pub target: Target,
    /// Lo elegido en «Cómo imprime» para esa impresora.
    pub way: Way,
    /// Resolución elegida aquí o en Vendix para esa impresora.
    pub dpi: Option<Dpi>,
    pub allowed_at: SystemTime,
}

impl SheetOrder {
    /// Un reloj que retrocede no cuenta como espera.
    fn time_left(&self) -> Option<Duration> {
        sheet::time_left(self.allowed_at.elapsed().unwrap_or_default())
    }
}

pub enum Order {
    Test(Job),
    Sheet(SheetOrder),
}

pub enum Reply {
    Tested(Record),
    /// La impresora ya tiene la hoja (`claim_id`); falta ver si sale de la cola.
    Sent(String),
    Done(String, Outcome),
    /// Por dónde salió la última hoja de esa impresora (`Target::id`), para el reporte.
    Route(String, String),
}

/// Lo que quedó entregado.
struct Handed {
    /// Trabajos en la cola de Windows, si la impresora es de Windows.
    jobs: Vec<u32>,
    /// Los que se enviaron: directo va todo en uno; por el controlador, uno por copia.
    sent: usize,
}

pub fn spawn(data: PathBuf, reply: impl Fn(Reply) + Clone + Send + 'static) -> Sender<Order> {
    let (tx, rx) = channel();
    std::thread::spawn(move || Worker::new(data).run(&rx, reply));
    tx
}

pub struct Worker {
    data: PathBuf,
    engine: Option<Engine>,
    /// La falla pudo ser de WebView2 y no de la impresora: conviene abrir otro.
    suspect: bool,
}

fn ms(since: Instant) -> u64 {
    since.elapsed().as_millis() as u64
}

impl Worker {
    /// Se crea y se usa en el mismo hilo: WebView2 lo exige.
    pub fn new(data: PathBuf) -> Self {
        let _ = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        Self {
            data: data.join("impresion"),
            engine: None,
            suspect: false,
        }
    }

    fn run(mut self, rx: &Receiver<Order>, reply: impl Fn(Reply) + Clone + Send + 'static) {
        let mut last = Instant::now();
        loop {
            // Sin WebView2 abierto el hilo duerme del todo.
            let order = if self.engine.is_some() {
                match rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(o) => o,
                    Err(RecvTimeoutError::Disconnected) => return,
                    Err(RecvTimeoutError::Timeout) => {
                        pump(Duration::ZERO);
                        if last.elapsed() > KEEP_ENGINE {
                            self.engine = None;
                        }
                        continue;
                    }
                }
            } else {
                match rx.recv() {
                    Ok(o) => o,
                    Err(_) => return,
                }
            };
            match order {
                Order::Test(job) => reply(Reply::Tested(self.print(&job))),
                Order::Sheet(order) => self.sheet(&order, &reply),
            }
            last = Instant::now();
        }
    }

    /// Imprime una hoja de Vendix. Lo que tarde Windows en pasarla a la impresora
    /// se mira en otro hilo, para que otra impresora no espere.
    fn sheet(&mut self, o: &SheetOrder, reply: &(impl Fn(Reply) + Clone + Send + 'static)) {
        let claim = o.sheet.claim_id.clone();
        let mut note = None;
        let result = self.put(o, &mut note);
        if let Some(mut note) = note {
            if let Err(fault) = &result {
                note = format!("{note}. Falló: {}", fault.text);
            }
            reply(Reply::Route(o.target.id(), note));
        }
        match result {
            Err(fault) => {
                if self.suspect {
                    self.engine = None;
                }
                reply(Reply::Done(claim, fault.into()));
            }
            Ok(Handed { jobs, sent }) => match &o.target {
                Target::Windows(name) if !jobs.is_empty() => {
                    reply(Reply::Sent(claim.clone()));
                    let (name, reply) = (name.clone(), reply.clone());
                    let limit = if o.sheet.page.is_some() {
                        o.time_left().unwrap_or_default().max(spooler::LAST_LOOK)
                    } else {
                        spooler::TOO_LONG
                    };
                    std::thread::spawn(move || {
                        let outcome = spooler::settle(&name, &jobs, sent, limit)
                            .map_or_else(Outcome::from, |()| Outcome::Impreso);
                        reply(Reply::Done(claim, outcome));
                    });
                }
                _ => reply(Reply::Done(claim, Outcome::Impreso)),
            },
        }
    }

    /// Entrega todas las copias. `note` queda con la vía aunque falle: es cuando más sirve.
    fn put(&mut self, o: &SheetOrder, note: &mut Option<String>) -> Result<Handed, Fault> {
        self.suspect = false;
        // Un reloj que retrocede no cuenta como espera.
        if o.allowed_at.elapsed().is_ok_and(|t| t > STALE) {
            return Err("El equipo estuvo suspendido antes de imprimir.".into());
        }
        let s = &o.sheet;
        if let Some(page) = s.page {
            return self.put_pages(o, page, note);
        }
        let copies = copies(s);
        let printer = match &o.target {
            Target::Windows(name) => Some(spooler::ready(name)?),
            Target::Network(..) => None,
        };
        let document = s.document();
        self.suspect = true;
        self.open_engine()?;
        let engine = self.engine.as_ref().expect("se acaba de abrir");
        let head = head_of(s.paper_width_mm, o.dpi, printer.as_ref());
        // Directo no usa el papel del controlador: se maqueta al del rollo.
        let direct = direct_layout(s.paper_width_mm, head);
        let load = |layout: PageLayout| engine.load(&s.html, layout.page_width_mm, &html::fit_js(layout, &document));
        let mut page = load(match &printer {
            Some(p) if o.way != Way::Direct => paper_layout(s.paper_width_mm, p.page),
            _ => direct,
        })?;
        if let Some(p) = &printer {
            let mut plan = Plan::new(p, o.way, s.paper_width_mm, page);
            let printed = plan.print(engine, &p.name, page, copies);
            *note = Some(plan.note);
            if printed?.is_some() {
                self.suspect = false;
                return Ok(Handed {
                    jobs: spooler::jobs_named(&p.name, &document)?,
                    sent: copies as usize,
                });
            }
            *note = note.take().map(|n| format!("{n}. Cabezal: {}", head.label()));
            if o.way != Way::Direct {
                page = load(direct)?;
            }
        }
        let image = rasterize(engine.pdf(page)?, head.paper_dots())?;
        let bytes = escpos::render_image(&image, head).repeat(copies as usize);
        self.suspect = false;
        let jobs = match &o.target {
            Target::Windows(name) => vec![spooler::send_raw(name, &document, &bytes)?],
            Target::Network(ip, port) => net::send(*ip, *port, &bytes).map(|_| Vec::new())?,
        };
        Ok(Handed { jobs, sent: 1 })
    }

    /// Una hoja carta, media carta o A4, siempre por el controlador: es el que sabe de
    /// bandejas, tinta y papel.
    fn put_pages(&mut self, o: &SheetOrder, page: SheetPage, note: &mut Option<String>) -> Result<Handed, Fault> {
        let Target::Windows(name) = &o.target else {
            return Err(
                "Una impresora de red solo imprime en rollo. Para imprimir hojas, instálala en Windows.".into(),
            );
        };
        let s = &o.sheet;
        let printer = spooler::ready(name)?;
        let (short, long) = page.paper();
        let mut plan = page.plan(printer.page, spooler::accepted(&printer, short, long))?;
        *note = Some(plan.first.label());
        let document = s.document();
        self.suspect = true;
        self.open_engine()?;
        let engine = self.engine.as_ref().expect("se acaba de abrir");
        let load =
            |placed: sheet::Placed| engine.load(&s.html, placed.short_mm, &html::sheet_js(placed.margins, &document));
        load(plan.first)?;
        let copies = copies(s);
        let mut done = 0;
        while done < copies {
            let left = o
                .time_left()
                .ok_or_else(|| partial("La impresora tardó demasiado.".into(), done, copies))?;
            match engine
                .print_sheet(name, &plan, left)
                .map_err(|f| partial(f, done, copies))?
            {
                // Rechazó la medida sin imprimir: sale en el papel que tiene.
                Some(own) => {
                    plan = sheet::Plan {
                        first: own,
                        fallback: None,
                    };
                    *note = Some(own.label());
                    load(own).map_err(|e| partial(e.into(), done, copies))?;
                }
                None => done += 1,
            }
        }
        self.suspect = false;
        Ok(Handed {
            jobs: spooler::jobs_named(name, &document)?,
            sent: copies as usize,
        })
    }

    /// `true` si hubo que abrir WebView2.
    fn open_engine(&mut self) -> Result<bool, String> {
        if self.engine.is_some() {
            return Ok(false);
        }
        self.engine = Some(Engine::start(&self.data)?);
        Ok(true)
    }

    pub fn print(&mut self, job: &Job) -> Record {
        let mut way = None;
        let result = match job.via {
            Via::Rapida => self.fast(job),
            Via::Diseno => self.design(job, &mut way),
        };
        if result.is_err() {
            // Tras un fallo, la siguiente prueba arranca con un WebView2 nuevo.
            self.engine = None;
        }
        let mut record = Record::new(job, result);
        if record.error.is_some() {
            record.measures.notes.extend(way);
        }
        record
    }

    fn fast(&mut self, job: &Job) -> Result<Measures, Fault> {
        let start = Instant::now();
        let printer = match &job.target {
            Target::Windows(name) => spooler::find(name).ok(),
            Target::Network(..) => None,
        };
        let head = head_of(job.roll.paper_mm(), job.dpi, printer.as_ref());
        let bytes = escpos::render(&job.document(), head, job.charset, &Mono::from_png(LOGO)?)?;
        let m = Measures {
            prepare_ms: ms(start),
            notes: vec![format!("Cabezal: {}", head.label())],
            ..Default::default()
        };
        deliver(job, &bytes, m)
    }

    /// `way` queda con la vía aunque falle.
    fn design(&mut self, job: &Job, way: &mut Option<String>) -> Result<Measures, Fault> {
        let start = Instant::now();
        let mut m = Measures::default();
        let printer = match &job.target {
            Target::Windows(name) => Some(spooler::find(name)?),
            Target::Network(..) => None,
        };
        let paper_mm = job.roll.paper_mm();
        let driver = printer.as_ref().and_then(|p| p.page);
        if let Some(d) = driver {
            m.notes.push(format!(
                "El controlador declara papel de {:.0} × {:.0} mm e imprime {:.0} mm",
                d.paper_width_mm, d.paper_height_mm, d.printable_width_mm
            ));
        }
        if self.open_engine()? {
            m.notes
                .push(format!("Incluye {} ms de abrir WebView2 por primera vez", ms(start)));
        }
        let engine = self.engine.as_ref().expect("se acaba de abrir");
        let head = head_of(paper_mm, job.dpi, printer.as_ref());
        let direct = direct_layout(paper_mm, head);
        let load = |layout: PageLayout| {
            let html = html::render(&job.document(), job.roll, layout, LOGO)?;
            engine.load(&html, layout.page_width_mm, html::MEASURE_JS)
        };
        let mut page = load(if printer.is_some() && job.way != Way::Direct {
            paper_layout(paper_mm, driver)
        } else {
            direct
        })?;
        m.notes.push(format!(
            "Página pedida de {:.0} × {:.0} mm",
            page.width_mm, page.height_mm
        ));
        if let Some(p) = &printer {
            m.prepare_ms = ms(start);
            let handing = Instant::now();
            let mut plan = Plan::new(p, job.way, paper_mm, page);
            let printed = plan.print(engine, &p.name, page, 1);
            *way = Some(plan.note.clone());
            m.notes.push(plan.note);
            if let Some(printed) = printed? {
                if let Printed::OwnPaper = printed {
                    m.notes
                        .push("El controlador no aceptó papel a la medida; se usó el suyo".into());
                }
                m.notes.extend(driver.and_then(|d| paper_warning(d, paper_mm)));
                m.send_ms = ms(handing);
                watch_queue(&p.name, &mut m);
                return Ok(m);
            }
            if job.way != Way::Direct {
                page = load(direct)?;
            }
        }
        m.notes.push(format!("Cabezal: {}", head.label()));
        let image = rasterize(engine.pdf(page)?, head.paper_dots())?;
        let bytes = escpos::render_image(&image, head);
        m.prepare_ms = ms(start);
        deliver(job, &bytes, m)
    }
}

/// Por dónde sale una hoja ya medida en una impresora de Windows. Se decide antes de
/// mandar nada y no se cambia después: así nunca sale dos veces.
struct Plan {
    route: Route,
    /// Si el controlador rechaza la hoja se puede mandar directo.
    may_go_direct: bool,
    /// Alto del papel del controlador, si es de rollo.
    own_mm: Option<f64>,
    accepted: Option<DriverPage>,
    /// Para el reporte.
    note: String,
}

impl Plan {
    fn new(p: &WinPrinter, way: Way, paper_mm: u32, page: Page) -> Self {
        let height = height(page);
        let accepted = if way == Way::Direct {
            None
        } else {
            spooler::accepted(p, page.width_mm, page.height_mm)
        };
        let known = way == Way::Auto && speaks_escpos(&p.driver, &p.name, paper_mm, p.page);
        let escpos = known && spooler::passes_raw(&p.name);
        let route = route::choose(way, escpos, height, paper_mm, p.page, accepted);
        let mut note = route::explain(route, way, page.width_mm, height, accepted);
        if known && !escpos {
            note.push_str(". Este controlador no deja pasar la vía directa");
        }
        Self {
            route,
            may_go_direct: escpos,
            own_mm: route::own_roll_mm(p.page, paper_mm),
            accepted,
            note,
        }
    }

    /// Imprime por el controlador. `None`: no se mandó nada y va directo.
    fn print(&mut self, engine: &Engine, name: &str, mut page: Page, copies: u32) -> Result<Option<Printed>, Fault> {
        let custom = match self.route {
            Route::Direct => return Ok(None),
            Route::DriverSheet(height_mm) => {
                page.height_mm = height_mm;
                false
            }
            Route::Fitted => true,
        };
        let own = Page {
            height_mm: self.own_mm.unwrap_or(page.height_mm),
            ..page
        };
        let mut last = Printed::Fitted;
        for done in 0..copies {
            // Con una copia afuera ya no se cambia de vía.
            let own_paper = done > 0 || !self.may_go_direct;
            last = engine
                .print(name, page, custom, own_paper.then_some(own))
                .map_err(|f| partial(f, done, copies))?;
            if let Printed::Refused = last {
                let took = route::explain(Route::Direct, Way::Auto, page.width_mm, height(page), self.accepted);
                self.note = format!("{took}. Al imprimir, el controlador rechazó la hoja");
                return Ok(None);
            }
        }
        Ok(Some(last))
    }
}

/// El cabezal al que se le mandan los puntos.
pub fn head_of(paper_mm: u32, chosen: Option<Dpi>, printer: Option<&WinPrinter>) -> Head {
    head(
        paper_mm,
        chosen,
        printer.map_or(0, |p| p.dpi),
        printer.and_then(|p| p.page),
    )
}

fn height(page: Page) -> Height {
    Height {
        content_mm: page.content_mm,
        page_mm: page.height_mm,
    }
}

fn copies(sheet: &Sheet) -> u32 {
    sheet.copies.clamp(1, MAX_COPIES)
}

/// Si ya salió alguna copia, repetir todo la duplicaría.
fn partial(fault: Fault, done: u32, copies: u32) -> Fault {
    if done == 0 {
        fault
    } else {
        Fault::doubtful(format!("Salieron {done} de {copies} copias. {}", fault.text))
    }
}

fn watch_queue(name: &str, m: &mut Measures) {
    match spooler::wait_queue(name, QUEUE_LIMIT) {
        Ok(t) => m.queue_ms = Some(t),
        Err(e) => m.notes.push(e),
    }
}

/// Entrega bytes ya listos a Windows o a la red.
fn deliver(job: &Job, bytes: &[u8], mut m: Measures) -> Result<Measures, Fault> {
    m.bytes = Some(bytes.len());
    let start = Instant::now();
    match &job.target {
        Target::Windows(name) => {
            spooler::send_raw(name, &format!("Vendix Print · {}", job.title()), bytes)?;
            m.send_ms = ms(start);
            watch_queue(name, &mut m);
        }
        Target::Network(ip, port) => {
            let health = net::send(*ip, *port, bytes)?;
            m.send_ms = ms(start);
            m.notes.push(format!("Estado: {}", health.label()));
        }
    }
    Ok(m)
}
