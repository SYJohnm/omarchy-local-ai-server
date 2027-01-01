//! The server process. No systemd here: a child process with CREATE_NO_WINDOW, so nothing
//! ever flashes a console, and its output is read on a thread into a channel the panel
//! drains. A server already listening on the port when the panel starts is reported as
//! adopted rather than fought over, the way the Omarchy widget adopts one.

use std::io::{BufRead, BufReader, Read};
use std::net::TcpStream;
use std::os::windows::process::CommandExt;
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
        let ok = unsafe { AssignProcessToJobObject(job as *mut _, child.as_raw_handle() as *mut _) };
        // shortcut: an unassigned child outlives the panel; upgrade to
        // CREATE_SUSPENDED + assign + ResumeThread if this ever fires in the field
        if ok == 0 {
            eprintln!("local-ai-server: could not assign child to job object; it may outlive this panel");
        }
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
    Adopted(Kind),
    /// The port is taken by something that is not a server we know.
    Busy,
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
    /// A server left behind by an earlier panel: its process, which we can still stop
    /// even though we have neither its handle nor its output.
    pub adopted_pid: Option<u32>,
    /// Where this server listens and what its saved prompt is called, when it keeps one.
    cache: Option<(u16, String)>,
    restored: bool,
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
        // "taken" is not "a server": ask what is there before claiming to adopt it
        let (state, adopted_pid) = match listening_kind(port) {
            Some(kind) => (State::Adopted(kind), pid_on_port(port)),
            None if port_is_taken(port) => (State::Busy, None),
            None => (State::Stopped, None),
        };
        Server {
            child: None,
            rx,
            tx,
            state,
            adopted_pid,
            rate: 0.0,
            prefill: 0.0,
            log: Vec::new(),
            history: Vec::new(),
            experts: None,
            cache: None,
            restored: false,
            reading: None,
            prompt_tokens: 0,
            kind: Kind::Strata,
        }
    }

    /// Ours, or one we inherited and can still stop.
    pub fn running(&self) -> bool {
        self.child.is_some() || self.adopted_pid.is_some()
    }

    /// Running, but not by us: no pipes, so no rate and no state beyond what the port says.
    pub fn is_adopted(&self) -> bool {
        self.child.is_none() && self.adopted_pid.is_some()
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
        // Only llama.cpp needs the panel to move its prompt around a restart; strata
        // was given --prompt-cache and does it itself.
        self.cache = (settings.prompt_cache && build.kind == Kind::LlamaCpp)
            .then(|| (port, cache_file(model)));
        self.restored = false;
        self.start(build, args, env, State::Loading);
    }

    /// A decision model: the same llama-server binary, its own port and layer count.
    pub fn serve_decision(
        &mut self,
        exe: &std::path::Path,
        model: &std::path::Path,
        port: u16,
        ngl: i32,
        threads: u32,
    ) {
        if self.child.is_some() {
            return;
        }
        let build = Build {
            kind: Kind::SystemOne,
            path: exe.to_path_buf(),
            name: "systemone".into(),
        };
        let args = engine::sysone_args(model, port, ngl, threads);
        self.start(&build, args, Vec::new(), State::Loading);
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
        // The killed server's reader threads may still deliver for a moment; anything
        // they queued must not mark the new one Ready or Failed.
        while self.rx.try_recv().is_ok() {}
        self.log.clear();
        self.history.clear();
        self.experts = None;
        self.adopted_pid = None;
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
        // Write the prompt out before the process goes, which is the whole difference
        // between stopping a server and killing it. The save runs on its own thread:
        // a server that does not answer must not freeze the panel for the POST's
        // whole timeout (stop is called from the UI, restarts, quit and Drop).
        if self.state == State::Ready {
            if let Some((port, file)) = self.cache.clone() {
                if let Some(c) = self.child.take() {
                    thread::spawn(move || {
                        save_prompt(port, &file);
                        c.kill().ok();
                        c.wait().ok();
                    });
                }
            }
        }
        if let Some(c) = self.child.as_mut() {
            c.kill().ok();
            c.wait().ok();
        }
        // one we inherited: no handle, but the process is there to be ended
        if let Some(pid) = self.adopted_pid.take() {
            terminate(pid);
        }
        self.child = None;
        self.cache = None;
        self.restored = false;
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
        // Once it is up, take last run's prompt back. On its own thread: the file can
        // be a gigabyte and the panel has a tick to keep.
        if self.state == State::Ready && !self.restored {
            self.restored = true;
            if let Some((port, file)) = self.cache.clone() {
                thread::spawn(move || restore_prompt(port, &file));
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
    fn a_saved_prompt_is_named_after_its_model_and_nothing_else() {
        assert_eq!(cache_file("qwen36"), "qwen36.bin");
        // the server only accepts letters, digits, - _ . and no folder
        let f = cache_file("Qwen3.6-35B/A3B:q8");
        assert_eq!(f, "Qwen3.6-35B-A3B-q8.bin");
        assert!(!f.contains('/') && !f.contains(':'));
    }

    #[test]
    fn only_a_real_server_is_adopted() {
        let strata = r#"{"build_info":"rustingstrata 1.4.4","model_alias":"Qwen"}"#;
        let llama = r#"{"build_info":"b6421-ac3f1","default_generation_settings":{}}"#;
        assert_eq!(kind_from_props(strata), Some(Kind::Strata));
        assert_eq!(kind_from_props(llama), Some(Kind::LlamaCpp));
        // a web server on the same port is not a model server
        assert_eq!(kind_from_props("<!doctype html><title>hello</title>"), None);
        assert_eq!(kind_from_props(""), None);
    }

    #[test]
    fn reads_the_model_and_its_effort_levels_from_the_models_reply() {
        let strata = r#"{"data":[{"created":1,"id":"Qwen4-35B-A3B","meta":{"n_ctx":131072,"reasoning_effort":["off","low","high","xhigh"]},"object":"model","owned_by":"strata"}],"object":"list"}"#;
        assert_eq!(
            model_info_from(strata),
            Some((
                "Qwen4-35B-A3B".into(),
                ["off", "low", "high", "xhigh"].iter().map(|s| s.to_string()).collect()
            ))
        );
        // engines that list no efforts, or no model yet, leave the list empty
        assert_eq!(
            model_info_from(r#"{"data":[{"id":"qwen","meta":{"reasoning_effort":[]}}]}"#),
            Some(("qwen".into(), Vec::new()))
        );
        assert_eq!(
            model_info_from(r#"{"data":[{"id":"qwen"}]}"#),
            Some(("qwen".into(), Vec::new()))
        );
        for bad in ["", "not json", r#"{"data":[]}"#, r#"{"data":[{"id":1}]}"#] {
            assert_eq!(model_info_from(bad), None);
        }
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

/// One bare HTTP GET, because asking what is on a port is not worth a client crate.
fn get(port: u16, path: &str) -> Option<String> {
    use std::io::{Read, Write};
    let mut sock = TcpStream::connect_timeout(
        &([127, 0, 0, 1], port).into(),
        Duration::from_millis(300),
    )
    .ok()?;
    sock.set_read_timeout(Some(Duration::from_millis(700))).ok()?;
    sock.write_all(
        format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").as_bytes(),
    )
    .ok()?;
    let mut body = Vec::new();
    // a few KB is plenty for one model, and the rest of the list can name many files
    sock.take(65536).read_to_end(&mut body).ok()?;
    Some(String::from_utf8_lossy(&body).into_owned())
}

/// The model a running server lists first, and the `reasoning_effort` levels it
/// honours (`meta.reasoning_effort`). Missing fields leave the list empty.
pub fn model_info(port: u16) -> Option<(String, Vec<String>)> {
    let raw = get(port, "/v1/models")?;
    let body = raw.split_once("\r\n\r\n").map_or(raw.as_str(), |(_, b)| b);
    model_info_from(body)
}

fn model_info_from(body: &str) -> Option<(String, Vec<String>)> {
    let v: serde_json::Value = serde_json::from_str(body.trim()).ok()?;
    let first = &v["data"][0];
    let model = first["id"].as_str()?.to_string();
    let efforts = first["meta"]["reasoning_effort"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    Some((model, efforts))
}

/// Which engine is already listening, if the thing on the port is one at all. A port
/// being taken is not the same as a server being there: without this the panel adopts
/// whatever happens to be bound, and says it is a model server.
pub fn listening_kind(port: u16) -> Option<Kind> {
    if let Some(body) = get(port, "/props") {
        if let Some(k) = kind_from_props(&body) {
            return Some(k);
        }
    }
    get(port, "/api/version")
        .filter(|b| b.contains("\"version\""))
        .map(|_| Kind::Ollama)
}

/// `/props` carries a build_info line; RustingStrata names itself in it, and llama.cpp
/// and the decision models answer the same route from the same code.
pub fn kind_from_props(body: &str) -> Option<Kind> {
    if !body.contains("build_info") {
        return None;
    }
    if body.to_lowercase().contains("rustingstrata") {
        Some(Kind::Strata)
    } else {
        Some(Kind::LlamaCpp)
    }
}

/// Who is listening on a loopback port. A panel that was killed outright leaves its
/// server behind, and the next panel has neither its handle nor its pipes - but the
/// process is still there to be found, and found means it can be stopped.
pub fn pid_on_port(port: u16) -> Option<u32> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::AF_INET;
    unsafe {
        let mut size: u32 = 0;
        GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut size,
            0,
            AF_INET as u32,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        );
        if size == 0 {
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        if GetExtendedTcpTable(
            buf.as_mut_ptr() as *mut _,
            &mut size,
            0,
            AF_INET as u32,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        ) != 0
        {
            return None;
        }
        let table = &*(buf.as_ptr() as *const MIB_TCPTABLE_OWNER_PID);
        let rows = std::slice::from_raw_parts(table.table.as_ptr(), table.dwNumEntries as usize);
        rows.iter()
            // the port is big-endian in the table, and only the low half is the port
            .find(|r| u16::from_be((r.dwLocalPort & 0xffff) as u16) == port)
            .map(|r| r.dwOwningPid)
    }
}

/// Stop a process we did not start. Nothing gentler is available: a console program
/// with no console of ours cannot be sent Ctrl+C from here.
pub fn terminate(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    unsafe {
        let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if h.is_null() {
            return false;
        }
        let ok = TerminateProcess(h, 1) != 0;
        CloseHandle(h);
        ok
    }
}

/// A saved prompt is named after the model, because a server only reads back a file
/// written by the same model and the same cache type.
fn cache_name(model: &str, ext: &str) -> String {
    let safe: String = model
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '-' })
        .collect();
    format!("{safe}.{ext}")
}

/// llama.cpp's slot file, which the panel writes before a stop and reads after a load.
pub fn cache_file(model: &str) -> String {
    cache_name(model, "bin")
}

/// Strata's own file: `--prompt-cache` keeps every conversation's prefix in it as the
/// server runs, so the panel neither saves nor restores it.
pub fn warm_start_file(model: &str) -> String {
    cache_name(model, "strata")
}

/// One bare HTTP POST with a JSON body, for the two slot calls.
fn post(port: u16, path: &str, body: &str, wait: Duration) -> Option<String> {
    use std::io::{Read, Write};
    let mut sock =
        TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(300)).ok()?;
    sock.set_read_timeout(Some(wait)).ok()?;
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    sock.write_all(req.as_bytes()).ok()?;
    let mut out = Vec::new();
    sock.take(4096).read_to_end(&mut out).ok()?;
    Some(String::from_utf8_lossy(&out).into_owned())
}

/// Ask the server to write slot 0's prompt out. Done before stopping it, and waited
/// for: the file is the point of stopping gently rather than killing outright.
pub fn save_prompt(port: u16, file: &str) -> bool {
    // 2 s, not 20: this runs while the panel is being stopped; a slow save is worth
    // losing rather than holding the port (and the UI) for the full timeout.
    post(
        port,
        "/slots/0?action=save",
        &format!("{{\"filename\":\"{file}\"}}"),
        Duration::from_secs(2),
    )
    .is_some_and(|r| r.contains("n_saved") || r.contains("n_written"))
}

/// Read one back after a load. The next request whose prompt starts with those tokens
/// prefills only the rest.
pub fn restore_prompt(port: u16, file: &str) -> bool {
    post(
        port,
        "/slots/0?action=restore",
        &format!("{{\"filename\":\"{file}\"}}"),
        Duration::from_secs(20),
    )
    .is_some_and(|r| r.contains("n_restored") || r.contains("n_read"))
}
