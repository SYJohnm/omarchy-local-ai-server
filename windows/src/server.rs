//! The server process. No systemd here: a child process with CREATE_NO_WINDOW, so nothing
//! ever flashes a console, and its output is read on a thread into a channel the panel
//! drains. A server already listening on the port when the panel starts is reported as
//! adopted rather than fought over, the way the Omarchy widget adopts one.

use std::io::{BufRead, BufReader, Read};
use std::net::TcpStream;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, Sender};
use crate::engine::{self, Build, Kind};
use std::thread;
use std::time::Duration;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A job the server is put into, so it cannot outlive the panel. Whatever ends the
/// panel - Quit, the task manager, a crash - closes the last handle to the job and
/// Windows stops everything inside it. Without this a hard kill leaves a server behind
/// on the port, which the next panel can only report as someone else's and adopt.
fn kill_on_close_job() -> Option<isize> {
    use std::sync::OnceLock;
    use windows_sys::Win32::System::JobObjects::{
        SetInformationJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    static JOB: OnceLock<Option<isize>> = OnceLock::new();
    *JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        (ok != 0).then_some(job as isize)
    })
}

fn put_in_job(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
    if let Some(job) = kill_on_close_job() {
        unsafe { AssignProcessToJobObject(job as *mut _, child.as_raw_handle() as *mut _) };
    }
}
const LOG_LINES: usize = 400;

#[derive(PartialEq, Clone, Debug)]
pub enum State {
    Stopped,
    Loading,
    Ready,
    Calibrating,
    /// Someone else's server is on the port; we did not start it and will not kill it.
    Adopted,
    Failed(String),
}

enum Event {
    Line(String),
    Rate(f32),
    Prefill(f32),
    /// Tokens of the prompt read so far, and how many there are in all.
    Read(u32, u32),
    Done,
    State(State),
}

pub struct Server {
    child: Option<Child>,
    rx: Receiver<Event>,
    tx: Sender<Event>,
    pub state: State,
    pub rate: f32,
    pub prefill: f32,
    pub log: Vec<String>,
    /// Recent decode rates, for the sparkline.
    pub history: Vec<f32>,
    /// Experts the load fitted in VRAM, out of all of them: what share of the model the
    /// card actually carries.
    pub experts: Option<(u32, u32)>,
    /// How far into the prompt the server is, while it is still reading one. None once
    /// the reply starts, so the icon can go back to showing the rate.
    pub reading: Option<f32>,
    prompt_tokens: u32,
    /// Whose output we are reading, which decides how it is read.
    pub kind: Kind,
}

pub fn exe() -> PathBuf {
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
    PathBuf::from(local).join(r"Programs\RustingStrata\rustingstrata.exe")
}

pub fn installed() -> bool {
    exe().exists()
}

pub fn port_is_taken(port: u16) -> bool {
    TcpStream::connect_timeout(
        &([127, 0, 0, 1], port).into(),
        Duration::from_millis(150),
    )
    .is_ok()
}

impl Server {
    pub fn new(port: u16) -> Self {
        let (tx, rx) = channel();
        let state = if port_is_taken(port) { State::Adopted } else { State::Stopped };
        Server {
            child: None,
            rx,
            tx,
            state,
            rate: 0.0,
            prefill: 0.0,
            log: Vec::new(),
            history: Vec::new(),
            experts: None,
            reading: None,
            prompt_tokens: 0,
            kind: Kind::Strata,
        }
    }

    pub fn running(&self) -> bool {
        self.child.is_some()
    }

    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().map(|c| c.id())
    }

    /// How much of the model the card carries, 0.0 to 1.0, once the load has said so.
    pub fn gpu_share(&self) -> Option<f32> {
        self.experts
            .filter(|(_, all)| *all > 0)
            .map(|(resident, all)| resident as f32 / all as f32)
    }

    pub fn serve(&mut self, build: &Build, model: &str, port: u16, settings: &crate::settings::Settings) {
        if self.child.is_some() {
            return;
        }
        let args = engine::args(build, model, port, settings);
        let env = engine::env(build, port);
        self.start(build, args, env, State::Loading);
    }

    /// Only RustingStrata measures itself; the others have nothing to calibrate.
    pub fn calibrate(&mut self, build: &Build, model: &str) {
        if self.child.is_some() || build.kind != Kind::Strata {
            return;
        }
        let args = vec![
            "calibrate".to_string(),
            "--preset".to_string(),
            crate::preset::path(model).display().to_string(),
        ];
        self.start(build, args, Vec::new(), State::Calibrating);
    }

    fn start(&mut self, build: &Build, args: Vec<String>, env: Vec<(String, String)>, state: State) {
        self.log.clear();
        self.history.clear();
        self.experts = None;
        self.reading = None;
        self.prompt_tokens = 0;
        self.rate = 0.0;
        self.prefill = 0.0;
        self.kind = build.kind;
        let mut cmd = Command::new(&build.path);
        cmd.args(&args);
        for (k, v) in env {
            cmd.env(k, v);
        }
        match cmd
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Err(e) => self.state = State::Failed(e.to_string()),
            Ok(mut child) => {
                put_in_job(&child);
                let streams: Vec<Box<dyn Read + Send>> = [
                    child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
                    child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
                ]
                .into_iter()
                .flatten()
                .collect();
                let kind = build.kind;
                for stream in streams {
                    let tx = self.tx.clone();
                    thread::spawn(move || {
                        for line in BufReader::new(stream).lines().map_while(Result::ok) {
                            let (pp, tg) = engine::rates(kind, &line);
                            if let Some(r) = tg {
                                tx.send(Event::Rate(r)).ok();
                            }
                            if let Some(total) = parse_prompt_total(&line) {
                                tx.send(Event::Read(0, total)).ok();
                            }
                            if let Some(done) = parse_prefill_tokens(&line) {
                                tx.send(Event::Read(done, 0)).ok();
                            }
                            if line.contains("] done:") {
                                tx.send(Event::Done).ok();
                            }
                            if let Some(p) = pp {
                                tx.send(Event::Prefill(p)).ok();
                            }
                            if let Some(s) = parse_state(kind, &line) {
                                tx.send(Event::State(s)).ok();
                            }
                            if tx.send(Event::Line(line)).is_err() {
                                break;
                            }
                        }
                    });
                }
                self.child = Some(child);
                self.state = state;
            }
        }
    }

    pub fn stop(&mut self) {
        if let Some(c) = self.child.as_mut() {
            c.kill().ok();
            c.wait().ok();
        }
        self.child = None;
        self.state = State::Stopped;
        self.rate = 0.0;
        self.prefill = 0.0;
        self.reading = None;
    }

    /// Drain what the server said since the last tick. Called on a timer by the panel.
    pub fn tick(&mut self) {
        while let Ok(ev) = self.rx.try_recv() {
            match ev {
                Event::Rate(r) => {
                    self.rate = r;
                    self.history.push(r);
                    if self.history.len() > 60 {
                        self.history.remove(0);
                    }
                }
                Event::Prefill(p) => self.prefill = p,
                Event::State(s) => self.state = s,
                Event::Read(done, total) => {
                    if total > 0 {
                        self.prompt_tokens = total;
                        self.reading = (total > 0).then_some(0.0);
                    } else if self.prompt_tokens > 0 {
                        self.reading = Some((done as f32 / self.prompt_tokens as f32).clamp(0.0, 1.0));
                    }
                }
                Event::Done => {
                    self.reading = None;
                    self.prompt_tokens = 0;
                }
                Event::Line(l) => {
                    if let Some(e) = parse_experts(&l) {
                        self.experts = Some(e);
                    }
                    self.log.push(l);
                    if self.log.len() > LOG_LINES {
                        self.log.remove(0);
                    }
                }
            }
        }
        // A child that died on its own must not leave the panel claiming it is up.
        if let Some(c) = self.child.as_mut() {
            if let Ok(Some(status)) = c.try_wait() {
                self.child = None;
                self.rate = 0.0;
                self.state = match (&self.state, status.success()) {
                    (State::Failed(_), _) => self.state.clone(),
                    (_, true) => State::Stopped,
                    (_, false) => State::Failed(
                        self.log
                            .iter()
                            .rev()
                            .find(|l| l.contains("rror"))
                            .cloned()
                            .unwrap_or_else(|| format!("exit {}", status.code().unwrap_or(-1))),
                    ),
                };
            }
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop();
    }
}

/// `decode: 21.0 tok/s, 63 tok` and `... decode 19.6 tok/s, prefill 6.6 tok/s`
pub fn parse_decode(line: &str) -> Option<f32> {
    number_after(line, "decode")
}

pub fn parse_prefill(line: &str) -> Option<f32> {
    number_after(line, "prefill")
}

fn number_after(line: &str, word: &str) -> Option<f32> {
    let after = line.split(word).nth(1)?;
    let num: String = after
        .trim_start_matches([':', ' '])
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let v: f32 = num.parse().ok()?;
    // "prefill 518 MB" in the memory plan line is not a rate
    after.contains("tok/s").then_some(v)
}

/// `request: POST /v1/chat/completions ... prompt=21 tok stream=false` - how long the
/// prompt is, which is what turns the prefill lines into a percentage.
pub fn parse_prompt_total(line: &str) -> Option<u32> {
    if !line.contains("] request:") {
        return None;
    }
    let after = line.split("prompt=").nth(1)?;
    after.split_whitespace().next()?.parse().ok()
}

/// `prefill: 8.9 tok/s, 16 tok` - the tokens of the prompt read so far.
pub fn parse_prefill_tokens(line: &str) -> Option<u32> {
    let after = line.split("prefill:").nth(1)?;
    let (_, tokens) = after.split_once(',')?;
    tokens.trim().split_whitespace().next()?.parse().ok()
}

/// `... expert slots 3690 MB, resident experts 2826/10240`
pub fn parse_experts(line: &str) -> Option<(u32, u32)> {
    let after = line.split("resident experts").nth(1)?;
    let field: String = after
        .trim()
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '/')
        .collect();
    let (a, b) = field.split_once('/')?;
    Some((a.parse().ok()?, b.parse().ok()?))
}

pub fn parse_state(kind: Kind, line: &str) -> Option<State> {
    if engine::is_ready(kind, line) {
        Some(State::Ready)
    } else if line.contains("] loading ") || line.contains("loading model") {
        Some(State::Loading)
    } else if line.contains("rror:") {
        Some(State::Failed(line.rsplit("rror:").next()?.trim().to_string()))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_rates_from_the_real_log_lines() {
        assert_eq!(parse_decode("[12:02:43] decode: 21.0 tok/s, 63 tok"), Some(21.0));
        let done = "[12:02:45] done: prompt=23 tok -> 126 tok in 6.43 s, decode 19.6 tok/s, prefill 6.6 tok/s, expert hit rate 61.5%";
        assert_eq!(parse_decode(done), Some(19.6));
        assert_eq!(parse_prefill(done), Some(6.6));
        // the load plan mentions prefill in MB: not a rate
        assert_eq!(parse_prefill("plan: weights 2784 MB (KV 1038 MB, prefill 518 MB)"), None);
    }

    #[test]
    fn follows_how_far_into_the_prompt_the_server_is() {
        let req = "[12:02:19] request: POST /v1/chat/completions key=open model=x prompt=4096 tok stream=false tools=0";
        assert_eq!(parse_prompt_total(req), Some(4096));
        // the done line also carries prompt=, and would reset the total mid-reply
        assert_eq!(parse_prompt_total("[12:02:45] done: prompt=23 tok (0 cached) -> 126 tok"), None);
        assert_eq!(parse_prefill_tokens("[12:02:56] prefill: 8.9 tok/s, 2048 tok"), Some(2048));
        assert_eq!(parse_prefill_tokens("[12:02:19] plan: prefill 518 MB"), None);
    }

    #[test]
    fn reads_how_many_experts_the_card_took() {
        let plan = "[12:02:19] plan: weights+state+scratch 2784 MB (KV 1038 MB for 100000 tokens, prefill 518 MB), expert slots 3690 MB, resident experts 2826/10240";
        assert_eq!(parse_experts(plan), Some((2826, 10240)));
        assert_eq!(parse_experts("[12:02:19] expert traffic: 11.4 MB per layer"), None);
    }

    #[test]
    fn reads_state_from_the_real_log_lines() {
        assert_eq!(parse_state(Kind::Strata, "[12:02:20] loaded Qwen3.6-35B"), Some(State::Ready));
        assert_eq!(parse_state(Kind::Strata, "[11:59:26] loading D:/models/x.gguf"), Some(State::Loading));
        assert!(matches!(parse_state(Kind::Strata, "E CUDA error: out of memory"), Some(State::Failed(_))));
        assert_eq!(parse_state(Kind::Strata, "[12:02:19] expert traffic: 11.4 MB"), None);
        // each engine says it is up in its own words
        assert_eq!(
            parse_state(Kind::LlamaCpp, "srv server_on_li: listening on http://127.0.0.1:9931"),
            Some(State::Ready)
        );
        assert_eq!(parse_state(Kind::LlamaCpp, "[12:02:20] loaded x"), None);
    }
}
