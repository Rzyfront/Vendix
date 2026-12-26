//! El único que imprime: un hilo que hace un trabajo a la vez, por cualquiera de
//! las dos vías. Cambiar de vía es cambiar `Job::via`, nada más.

use crate::design::{Engine, pump, rasterize};
use crate::spooler;
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant, SystemTime};
use vendix_print_core::api::{Outcome, Sheet};
use vendix_print_core::job::{Fault, Job, Measures, Record, Target, Via};
use vendix_print_core::layout::{PageLayout, page_layout, paper_layout, paper_warning};
use vendix_print_core::mono::Mono;
use vendix_print_core::paper::{DOTS_PER_MM, printable_mm};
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
    /// Sin pasar por el controlador de Windows.
    pub direct: bool,
    pub allowed_at: SystemTime,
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
        match self.put(o) {
            Err(fault) => {
                if self.suspect {
                    self.engine = None;
                }
                reply(Reply::Done(claim, fault.into()));
            }
            Ok(jobs) => match &o.target {
                Target::Windows(name) if !jobs.is_empty() => {
                    reply(Reply::Sent(claim.clone()));
                    let (name, reply) = (name.clone(), reply.clone());
                    // Directo va todo en un trabajo; por el controlador, uno por copia.
                    let sent = if o.direct { 1 } else { copies(&o.sheet) as usize };
                    std::thread::spawn(move || {
                        let outcome =
                            spooler::settle(&name, &jobs, sent).map_or_else(Outcome::from, |()| Outcome::Impreso);
                        reply(Reply::Done(claim, outcome));
                    });
                }
                _ => reply(Reply::Done(claim, Outcome::Impreso)),
            },
        }
    }

    /// Entrega todas las copias. Devuelve los trabajos que quedaron en la cola de
    /// Windows, si la impresora es de Windows.
    fn put(&mut self, o: &SheetOrder) -> Result<Vec<u32>, Fault> {
        self.suspect = false;
        // Un reloj que retrocede no cuenta como espera.
        if o.allowed_at.elapsed().is_ok_and(|t| t > STALE) {
            return Err("El equipo estuvo suspendido antes de imprimir.".into());
        }
        let s = &o.sheet;
        let copies = copies(s);
        let driver = match &o.target {
            Target::Windows(name) => spooler::ready(name)?.page,
            Target::Network(..) => None,
        };
        let document = s.document();
        let layout = paper_layout(s.paper_width_mm, driver.filter(|_| !o.direct));
        self.suspect = true;
        self.open_engine()?;
        let engine = self.engine.as_ref().expect("se acaba de abrir");
        let page = engine.load(&s.html, layout.page_width_mm, &html::fit_js(layout, &document))?;
        match &o.target {
            Target::Windows(name) if !o.direct => {
                for done in 0..copies {
                    engine.print(name, page).map_err(|f| partial(f, done, copies))?;
                }
                self.suspect = false;
                spooler::jobs_named(name, &document)
            }
            target => {
                let image = rasterize(engine.pdf(page)?, s.paper_width_mm * DOTS_PER_MM)?
                    .crop_center(printable_mm(s.paper_width_mm) * DOTS_PER_MM);
                let bytes = escpos::render_image(&image).repeat(copies as usize);
                self.suspect = false;
                match target {
                    Target::Windows(name) => Ok(vec![spooler::send_raw(name, &document, &bytes)?]),
                    Target::Network(ip, port) => net::send(*ip, *port, &bytes).map(|_| Vec::new()),
                }
            }
        }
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
        let result = match job.via {
            Via::Rapida => self.fast(job),
            Via::Diseno => self.design(job),
        };
        if result.is_err() {
            // Tras un fallo, la siguiente prueba arranca con un WebView2 nuevo.
            self.engine = None;
        }
        Record::new(job, result)
    }

    fn fast(&mut self, job: &Job) -> Result<Measures, Fault> {
        let start = Instant::now();
        let bytes = escpos::render(&job.document(), job.roll, job.charset, &Mono::from_png(LOGO)?)?;
        let m = Measures {
            prepare_ms: ms(start),
            ..Default::default()
        };
        deliver(job, &bytes, m)
    }

    fn design(&mut self, job: &Job) -> Result<Measures, Fault> {
        let start = Instant::now();
        let mut m = Measures::default();
        let driver = match &job.target {
            Target::Windows(name) => spooler::find(name)?.page,
            Target::Network(..) => None,
        };
        if let Some(d) = driver {
            m.notes.push(format!(
                "El controlador declara papel de {:.0} mm e imprime {:.0} mm",
                d.paper_width_mm, d.printable_width_mm
            ));
            m.notes.extend(paper_warning(d, job.roll.paper_mm()));
        }
        let layout: PageLayout = page_layout(job.roll, driver);
        let html = html::render(&job.document(), job.roll, layout, LOGO)?;
        if self.open_engine()? {
            m.notes
                .push(format!("Incluye {} ms de abrir WebView2 por primera vez", ms(start)));
        }
        let engine = self.engine.as_ref().expect("se acaba de abrir");
        let page = engine.load(&html, layout.page_width_mm, html::MEASURE_JS)?;
        m.notes.push(format!(
            "Página pedida de {:.0} × {:.0} mm, contenido de {:.0} mm",
            page.width_mm, page.height_mm, layout.content_width_mm
        ));
        match &job.target {
            Target::Windows(name) => {
                m.prepare_ms = ms(start);
                let start = Instant::now();
                if !engine.print(name, page)? {
                    m.notes
                        .push("El controlador no aceptó papel a la medida; se usó el suyo".into());
                }
                m.send_ms = ms(start);
                watch_queue(name, &mut m);
                Ok(m)
            }
            Target::Network(..) => {
                let image = rasterize(engine.pdf(page)?, job.roll.paper_dots())?.crop_center(job.roll.printable_dots());
                let bytes = escpos::render_image(&image);
                m.prepare_ms = ms(start);
                deliver(job, &bytes, m)
            }
        }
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
