//! Local AI Server, Windows. A tool in the tray, not an application you go and open: the
//! icon carries the state and the rate, and a left click drops a sheet above the
//! notification area. The sheet reads first and edits second - Server is the summary,
//! Model the list, Tuning the knobs - as the Omarchy panel does.
//!
//! It is drawn the way Panel.qml draws: paper with a hard offset shadow, an index tab
//! naming the engine, rows ruled underneath, keys that sink into their shadow. The
//! colours are the system's: there the shell theme, here the Windows accent.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod engine;
mod harness;
mod help;
mod llama;
mod preset;
mod server;
mod settings;
mod stats;
mod taskbar;
mod theme;
mod tray;

use std::cell::RefCell;
use std::rc::Rc;
use std::time::{Duration, Instant};

use engine::{Build, Kind};
use gpui::{
    div, point, prelude::*, px, rgb, size, App, Application, Bounds, Context, FontWeight,
    SharedString, Timer, Window, WindowBounds, WindowHandle, WindowKind, WindowOptions,
};
use server::{Server, State};
use settings::Settings;
use theme::Theme;

const FONT: &str = "JetBrainsMono NF";
const FLYOUT: (f32, f32) = (380.0, 430.0);

/// The plugin's icon set, same nf-fa-* codepoints as Panel.qml.
mod icon {
    pub const CHECK: &str = "\u{f00c}";
    pub const MINUS: &str = "\u{f068}";
    pub const REMOVE: &str = "\u{f00d}";
    pub const REFRESH: &str = "\u{f021}";
    pub const WARNING: &str = "\u{f071}";
}

const CTX_CHOICES: [u32; 4] = [8192, 32768, 65536, 100000];
const KV_CHOICES: [&str; 4] = ["f16", "q8", "q4", "q2"];

#[derive(PartialEq, Clone, Copy)]
enum Tab {
    Server,
    Model,
    Tuning,
    Decision,
    Settings,
    Log,
}

/// What a row edits when it is typed into.
#[derive(PartialEq, Clone)]
enum Field {
    /// A key of the current model's preset.
    Preset(String),
    /// A key of the panel's own settings.
    Setting(&'static str),
    /// One more entry for a list of folders or binaries, typed rather than browsed.
    Append(&'static str),
    /// A key of the current model's section in models.ini.
    Ini(String),
}

/// The one row being typed into. gpui has no text field, so this is the whole of it:
/// a buffer, a focus handle to receive the keys, and the field it will be written to.
struct Editing {
    field: Field,
    buffer: String,
    focus: gpui::FocusHandle,
    /// The value is selected when the row opens, so the first key replaces it rather
    /// than appending to it - which is what every other field in Windows does.
    fresh: bool,
}

/// What a Browse button is picking, and where it goes when it comes back.
#[derive(Clone, Copy, PartialEq)]
pub enum Pick {
    LlamaDir,
    ModelDir,
    Fork,
    /// The decision model's own GGUF, picked as a file.
    SysoneModel,
    /// A LoRA adapter for the chat model, picked as a file. It goes into the model's own
    /// section of models.ini as `lora`, which llama.cpp takes as `--lora`.
    Lora,
}

pub struct AppState {
    pub server: Server,
    /// The decision model, which runs beside the chat server rather than instead of it.
    pub decision: Server,
    pub probe: stats::Probe,
    pub window: Option<WindowHandle<Sheet>>,
    pub opened_at: Option<Instant>,
    pub settings: Settings,
    pub model: String,
    pub kind: Kind,
    pub builds: Vec<Build>,
    pub build: Option<Build>,
    pub models: Vec<String>,
    /// GGUFs on disk that no preset names yet.
    pub found: Vec<preset::Found>,
    /// What just happened, shown for a few seconds under the keys.
    pub note: Option<(String, Instant)>,
    /// Explorer runs on its own thread, so what it picked comes back through here.
    /// None means it was cancelled, which still has to be heard: the sheet stays open
    /// while a dialog is up, and would otherwise stay open for good.
    pub picked: (
        std::sync::mpsc::Sender<(Pick, Vec<std::path::PathBuf>)>,
        std::sync::mpsc::Receiver<(Pick, Vec<std::path::PathBuf>)>,
    ),
}

impl AppState {
    fn builds_here(&self) -> Vec<Build> {
        self.builds.iter().filter(|b| b.kind == self.kind).cloned().collect()
    }

    fn kinds_here(&self) -> Vec<Kind> {
        Kind::ALL
            .into_iter()
            .filter(|k| self.builds.iter().any(|b| b.kind == *k))
            .collect()
    }

    /// Where to look for bare GGUFs: what the settings say, else where the presets point.
    fn model_dirs(&self) -> Vec<std::path::PathBuf> {
        if self.settings.model_dirs.is_empty() {
            preset::guessed_dirs()
        } else {
            self.settings.model_dirs.clone()
        }
    }

    fn rescan(&mut self) {
        self.models = engine::models(self.kind, &self.settings);
        self.found = if self.kind == Kind::Strata {
            preset::scan(&self.model_dirs())
        } else {
            Vec::new()
        };
    }

    /// Open Explorer on a thread of its own: the dialog is modal and the panel's own
    /// loop has a server to keep watching.
    /// The list a settings key stands for.
    fn list_mut(&mut self, key: &str) -> &mut Vec<std::path::PathBuf> {
        match key {
            "llama_dirs" => &mut self.settings.llama_dirs,
            "forks" => &mut self.settings.forks,
            _ => &mut self.settings.model_dirs,
        }
    }

    fn drop_from(&mut self, key: &str, i: usize) {
        let list = self.list_mut(key);
        if i < list.len() {
            let gone = list.remove(i);
            self.settings.save();
            self.builds = engine::builds(&self.settings);
            self.rescan();
            self.say(format!("removed {}", preset::tail(&gone.display().to_string(), 30)));
        }
    }

    fn browse(&mut self, what: Pick) {
        let tx = self.picked.0.clone();
        let start = match what {
            Pick::LlamaDir => self.settings.llama_dirs.first().cloned(),
            Pick::ModelDir => self.model_dirs().first().cloned(),
            Pick::Fork => self.settings.llama_dirs.first().cloned(),
            Pick::SysoneModel => self
                .settings
                .sysone_model
                .as_ref()
                .and_then(|p| p.parent().map(std::path::Path::to_path_buf))
                .or_else(|| self.model_dirs().first().cloned()),
            Pick::Lora => self.model_dirs().first().cloned(),
        };
        std::thread::spawn(move || {
            let mut d = rfd::FileDialog::new();
            if let Some(dir) = start.filter(|p| p.exists()) {
                d = d.set_directory(dir);
            }
            // several at a time: models and forks are rarely all in one place
            let got = match what {
                Pick::SysoneModel => d
                    .set_title("Pick a decision model")
                    .add_filter("gguf", &["gguf"])
                    .pick_file()
                    .map(|p| vec![p]),
                Pick::Lora => d
                    .set_title("Pick a LoRA adapter")
                    .add_filter("gguf", &["gguf"])
                    .pick_file()
                    .map(|p| vec![p]),
                Pick::Fork => d
                    .set_title("Pick server binaries")
                    .add_filter("server", &["exe"])
                    .pick_files(),
                _ => d.set_title("Pick folders").pick_folders(),
            };
            tx.send((what, got.unwrap_or_default())).ok();
        });
    }

    /// Add what Explorer gave back, if it is not already there.
    fn take_picked(&mut self) -> bool {
        let mut any = false;
        while let Ok((what, got)) = self.picked.1.try_recv() {
            any = true;
            if got.is_empty() {
                continue;
            }
            if what == Pick::SysoneModel {
                self.settings.sysone_model = got.into_iter().next();
                self.settings.save();
                self.say("decision model set");
                continue;
            }
            if what == Pick::Lora {
                if let Some(path) = got.into_iter().next() {
                    let ini = self.settings.preset_dir.join("models.ini");
                    let model = self.model.clone();
                    engine::set_ini(&ini, &model, "lora", &path.display().to_string());
                    self.say("adapter set");
                    self.restart_if_running();
                }
                continue;
            }
            let list = match what {
                Pick::LlamaDir => &mut self.settings.llama_dirs,
                Pick::Fork => &mut self.settings.forks,
                // SysoneModel and Lora were taken above: each is one file, not a list
                Pick::ModelDir | Pick::SysoneModel | Pick::Lora => &mut self.settings.model_dirs,
            };
            let before = list.len();
            for path in got {
                if !list.contains(&path) {
                    list.push(path);
                }
            }
            let added = list.len() - before;
            self.settings.save();
            self.builds = engine::builds(&self.settings);
            self.rescan();
            self.say(format!("added {added}"));
        }
        any
    }

    fn say(&mut self, what: impl Into<String>) {
        self.note = Some((what.into(), Instant::now()));
    }

    /// What a harness needs to be pointed at this server.
    fn target(&self) -> harness::Target {
        let alias = match self.kind {
            Kind::Strata => preset::get(&self.model, "alias").unwrap_or_else(|| self.model.clone()),
            _ => self.model.clone(),
        };
        let ctx = match self.kind {
            Kind::Strata => preset::get(&self.model, "ctx").and_then(|v| v.parse().ok()).unwrap_or(0),
            Kind::LlamaCpp => {
                let args = engine::ini_args(&self.settings.preset_dir.join("models.ini"), &self.model);
                args.iter()
                    .position(|a| a == "--ctx-size")
                    .and_then(|i| args.get(i + 1))
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0)
            }
            Kind::Ollama | Kind::SystemOne => 0,
        };
        // The running server is the authority on the model's name and on the effort
        // levels its template honours (RustingStrata lists them in `/v1/models`).
        let info = server::model_info(self.settings.port);
        let alias = info
            .as_ref()
            .map(|(m, _)| m.clone())
            .unwrap_or(alias);
        let efforts = info.map(|(_, e)| e).unwrap_or_default();
        harness::Target {
            base_url: format!("http://127.0.0.1:{}/v1", self.settings.port),
            model: alias,
            ctx,
            port: self.settings.port,
            label: format!("{} (local)", self.kind.label()),
            engine: self.kind.key().to_string(),
            efforts,
        }
    }

    fn use_kind(&mut self, kind: Kind) {
        self.server.stop();
        self.kind = kind;
        self.build = self.builds_here().first().cloned();
        self.rescan();
        self.model = self.models.first().cloned().unwrap_or_default();
        self.settings.engine = kind.key().to_string();
        self.settings.build = self.build.as_ref().map(|b| b.path.clone());
        self.settings.save();
    }

    fn use_build(&mut self, build: Build) {
        let running = self.server.running();
        self.server.stop();
        self.build = Some(build.clone());
        self.settings.build = Some(build.path);
        self.settings.save();
        if running {
            self.start();
        }
    }

    /// The binary the decision model runs on: the one named in settings, else the
    /// first llama.cpp build this machine has, since it is the same server.
    fn sysone_build(&self) -> Option<Build> {
        if let Some(named) = self
            .settings
            .sysone_build
            .as_ref()
            .and_then(|p| self.builds.iter().find(|b| &b.path == p).cloned())
        {
            return Some(named);
        }
        // Decision models are in architectures only recent builds know - an older one
        // refuses the file outright - so the default is the newest binary, not the
        // first in the list.
        self.builds
            .iter()
            .filter(|b| b.kind == Kind::LlamaCpp)
            .max_by_key(|b| std::fs::metadata(&b.path).and_then(|m| m.modified()).ok())
            .cloned()
    }

    fn start_decision(&mut self) {
        let (Some(build), Some(model)) = (self.sysone_build(), self.settings.sysone_model.clone())
        else {
            return;
        };
        let s = &self.settings;
        let (port, ngl, threads) = (s.sysone_port, s.sysone_ngl, s.sysone_threads);
        self.decision.serve_decision(&build.path, &model, port, ngl, threads);
    }

    fn start(&mut self) {
        let Some(build) = self.build.clone() else { return };
        let (model, port) = (self.model.clone(), self.settings.port);
        let settings = &self.settings;
        self.server.serve(&build, &model, port, settings);
    }

    fn restart_if_running(&mut self) {
        if self.server.running() {
            self.server.stop();
            self.start();
        }
    }
}

pub struct Sheet {
    state: Rc<RefCell<AppState>>,
    theme: Theme,
    tab: Tab,
    /// Which folders of found models are unfolded.
    open_groups: std::collections::HashSet<String>,
    editing: Option<Editing>,
    /// Row ids for edit rows, leaked once per key instead of once per render.
    row_ids: RefCell<std::collections::HashMap<String, &'static str>>,
    /// Whose output the Log page is showing.
    log_decision: bool,
    log_scroll: gpui::ScrollHandle,
    /// How many lines were on the page last time, to know when to follow them down.
    log_seen: usize,
}

impl Sheet {
    fn new(state: Rc<RefCell<AppState>>) -> Self {
        let (accent, dark) = {
            let s = state.borrow();
            (s.settings.accent, s.settings.dark)
        };
        Sheet {
            state,
            theme: Theme::system(accent, dark),
            tab: Tab::Server,
            open_groups: std::collections::HashSet::new(),
            editing: None,
            row_ids: RefCell::new(std::collections::HashMap::new()),
            log_decision: false,
            log_scroll: gpui::ScrollHandle::new(),
            log_seen: 0,
        }
    }

    fn tone(theme: &Theme, state: &State) -> u32 {
        match state {
            State::Ready | State::Loading => theme.accent,
            State::Calibrating | State::Adopted(_) | State::Busy => theme.warn,
            State::Failed(_) => 0xd2_4646,
            State::Stopped => theme.quiet(),
        }
    }

    pub fn status_text(state: &State, rate: f32) -> String {
        match state {
            State::Ready if rate > 0.0 => format!("{rate:.1} tok/s"),
            State::Ready => "running".into(),
            State::Loading => "loading".into(),
            State::Calibrating => "calibrating".into(),
            State::Adopted(k) => format!("{} adopted", k.label()),
            State::Busy => "port busy".into(),
            State::Failed(_) => "failed".into(),
            State::Stopped => "stopped".into(),
        }
    }

    // --- pieces of the sheet ----------------------------------------------

    /// A fact: a rule, then label left and detail right. The rule belongs to the row, as
    /// on ruled paper, rather than a line of dots between the two.
    fn fact(&self, label: impl Into<SharedString>, detail: impl Into<SharedString>) -> impl IntoElement {
        let t = self.theme;
        div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(div().h(px(1.0)).bg(rgb(t.rule())))
            .child(
                div()
                    .flex()
                    .justify_between()
                    .gap_3()
                    .py(px(2.0))
                    .text_size(px(12.0))
                    .child(div().opacity(0.55).flex_none().child(label.into()))
                    .child(div().opacity(0.9).child(detail.into())),
            )
    }

    /// A fact whose value has a fixed set: one click commits the next, nothing to type.
    fn choice(
        &self,
        id: &'static str,
        label: impl Into<SharedString>,
        value: impl Into<SharedString>,
        cx: &mut Context<Self>,
        on_click: impl Fn(&mut Sheet, &mut Context<Sheet>) + 'static,
    ) -> impl IntoElement {
        let t = self.theme;
        let label = label.into();
        let help = help::for_row(id, label.as_ref());
        div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(div().h(px(1.0)).bg(rgb(t.rule())))
            .child(
                div()
                    .id(id)
                    .flex()
                    .justify_between()
                    .gap_3()
                    .py(px(2.0))
                    .px(px(4.0))
                    .rounded(px(6.0))
                    .text_size(px(12.0))
                    .hover(|s| s.bg(rgb(theme::tint(t.bg, t.text, 0.04))))
                    .when_some(help, |d, text| {
                        d.tooltip(move |_, cx| cx.new(|_| Tip { text: text.into(), theme: t }).into())
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        on_click(this, cx);
                        cx.notify();
                    }))
                    .child(div().opacity(0.85).flex_none().child(label))
                    .child(div().text_color(rgb(t.accent)).child(value.into())),
            )
    }

    /// A small index tab to pick one thing among a few, as on a file box.
    fn index_tab(
        &self,
        id: (&'static str, usize),
        label: impl Into<SharedString>,
        current: bool,
        cx: &mut Context<Self>,
        on_click: impl Fn(&mut Sheet, &mut Context<Sheet>) + 'static,
    ) -> impl IntoElement {
        let t = self.theme;
        div()
            .id(id)
            .px(px(8.0))
            .py(px(2.0))
            .rounded(px(3.0))
            .text_size(px(11.0))
            .font_weight(FontWeight::BOLD)
            .when(current, |d| d.bg(rgb(t.accent)).text_color(rgb(t.bg)))
            .when(!current, |d| d.bg(rgb(t.key_face(false))).opacity(0.75))
            .child(label.into())
            .on_click(cx.listener(move |this, _, _, cx| {
                on_click(this, cx);
                cx.notify();
            }))
    }

    /// Four bars lit from the bottom up as the card takes more of the model, then one
    /// small bar a measure. The shapes of ServerGauges in the QML.
    fn gauges(&self) -> impl IntoElement {
        let t = self.theme;
        let (share, st, rate, peak) = {
            let s = self.state.borrow();
            let peak = s.server.history.iter().cloned().fold(0.0f32, f32::max);
            (s.server.gpu_share(), s.probe.get(), s.server.rate, peak)
        };
        let lit = share.map(|s| (s * 4.0 - 0.001).ceil() as i32).unwrap_or(0);

        let mut stack = div().flex().flex_col().gap(px(1.0));
        for i in 0..4 {
            let on = share.is_some() && (4 - i) <= lit;
            stack = stack.child(
                div()
                    .w(px(14.0))
                    .h(px(3.0))
                    .rounded(px(1.0))
                    .border_1()
                    .border_color(rgb(if on { t.accent } else { t.key_edge() }))
                    .when(on, |d| d.bg(rgb(t.accent))),
            );
        }

        let bar = |label: &'static str, part: f32| {
            div()
                .flex()
                .items_center()
                .gap(px(4.0))
                .child(div().w(px(34.0)).text_size(px(9.0)).opacity(0.55).text_right().child(label))
                .child(
                    div()
                        .w(px(70.0))
                        .h(px(5.0))
                        .rounded(px(1.0))
                        .border_1()
                        .border_color(rgb(t.key_edge()))
                        .child(
                            div()
                                .h_full()
                                .w(px(68.0 * part.clamp(0.0, 1.0)))
                                .rounded(px(1.0))
                                .bg(rgb(t.accent)),
                        ),
                )
        };

        div()
            .flex()
            .items_center()
            .gap(px(6.0))
            .py(px(4.0))
            .child(stack)
            .child(div().text_size(px(11.0)).opacity(0.7).child(match share {
                Some(s) => format!("GPU {}%", (s * 100.0).round()),
                None => "GPU ?".to_string(),
            }))
            .child(div().flex_1())
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(bar(
                        "VRAM",
                        if st.vram_total_mb > 0 { st.vram_mb as f32 / st.vram_total_mb as f32 } else { 0.0 },
                    ))
                    .child(bar("CPU", st.cpu))
                    .child(bar("t/s", if peak > 0.0 { rate / peak } else { 0.0 })),
            )
    }

    /// A row that can be typed into: the value until it is clicked, then a box with the
    /// text and a caret. Enter writes it, Escape leaves it alone.
    /// The same id for the same key across renders, leaked once per key instead of
    /// once per render: tuning_page runs on every repaint while the panel is open.
    fn row_id(&self, key: &str) -> &'static str {
        let mut ids = self.row_ids.borrow_mut();
        if let Some(id) = ids.get(key) {
            return id;
        }
        let id: &'static str = Box::leak(key.to_string().into_boxed_str());
        ids.insert(key.to_string(), id);
        id
    }

    fn edit_row(
        &self,
        id: &'static str,
        label: impl Into<SharedString>,
        value: String,
        field: Field,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.theme;
        let label = label.into();
        let help = help::for_row(id, label.as_ref());
        let editing = self.editing.as_ref().filter(|e| e.field == field);
        let row = div().flex().flex_col().gap(px(2.0)).child(div().h(px(1.0)).bg(rgb(t.rule())));

        let Some(e) = editing else {
            let f = field.clone();
            // a path is told apart by its end, and the row is 26 characters wide
            let shown = if value.is_empty() {
                "-".to_string()
            } else {
                preset::middle(&value, 26)
            };
            return row.child(
                div()
                    .id(id)
                    .flex()
                    .justify_between()
                    .gap_3()
                    .py(px(2.0))
                    .px(px(4.0))
                    .rounded(px(6.0))
                    .text_size(px(12.0))
                    .hover(|s| s.bg(rgb(theme::tint(t.bg, t.text, 0.04))))
                    .when_some(help, |d, text| {
                        d.tooltip(move |_, cx| cx.new(|_| Tip { text: text.into(), theme: t }).into())
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        let focus = cx.focus_handle();
                        focus.focus(window);
                        this.editing = Some(Editing {
                            field: f.clone(),
                            buffer: value.clone(),
                            focus,
                            fresh: true,
                        });
                        cx.notify();
                    }))
                    .child(div().opacity(0.85).flex_none().child(label.clone()))
                    .child(div().opacity(0.45).child(shown)),
            );
        };

        row.child(
            div()
                .id(id)
                .track_focus(&e.focus)
                .flex()
                .justify_between()
                .items_center()
                .gap_2()
                .py(px(1.0))
                .px(px(4.0))
                .rounded(px(6.0))
                .text_size(px(12.0))
                .bg(rgb(theme::tint(t.bg, t.text, 0.08)))
                .on_key_down(cx.listener(|this, ev: &gpui::KeyDownEvent, _, cx| {
                    let Some(e) = this.editing.as_mut() else { return };
                    match ev.keystroke.key.as_str() {
                        "enter" => this.commit(cx),
                        "escape" => {
                            this.editing = None;
                        }
                        "backspace" => {
                            if e.fresh {
                                e.buffer.clear();
                                e.fresh = false;
                            } else {
                                e.buffer.pop();
                            }
                        }
                        "a" if ev.keystroke.modifiers.control => e.fresh = true,
                        "u" if ev.keystroke.modifiers.control => {
                            e.buffer.clear();
                            e.fresh = false;
                        }
                        _ => {
                            if let Some(ch) = ev.keystroke.key_char.as_deref() {
                                // control keys arrive with no printable character
                                if !ch.is_empty() && !ev.keystroke.modifiers.control {
                                    if e.fresh {
                                        e.buffer.clear();
                                        e.fresh = false;
                                    }
                                    e.buffer.push_str(ch);
                                }
                            }
                        }
                    }
                    cx.notify();
                }))
                .child(div().opacity(0.85).flex_none().child(label))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .child(
                            div()
                                .text_color(if e.fresh { rgb(t.bg) } else { rgb(t.accent) })
                                .when(e.fresh, |d| d.bg(rgb(t.accent)).px(px(2.0)))
                                .child(e.buffer.clone()),
                        )
                        .child(div().w(px(6.0)).h(px(12.0)).ml(px(1.0)).bg(rgb(t.accent))),
                ),
        )
    }

    /// Write what was typed where it belongs, and make it take effect.
    fn commit(&mut self, _cx: &mut Context<Self>) {
        let Some(e) = self.editing.take() else { return };
        let text = e.buffer.trim().to_string();
        let mut s = self.state.borrow_mut();
        match e.field {
            Field::Preset(key) => {
                let model = s.model.clone();
                // numbers and booleans go in bare, anything else is a string
                let quoted = if text.parse::<f64>().is_ok() || text == "true" || text == "false" {
                    text.clone()
                } else {
                    format!("\"{text}\"")
                };
                preset::set(&model, &key, &quoted);
                s.restart_if_running();
            }
            Field::Ini(key) => {
                let path = s.settings.preset_dir.join("models.ini");
                let model = s.model.clone();
                engine::set_ini(&path, &model, &key, &text);
                s.restart_if_running();
            }
            Field::Append(key) => {
                if !text.is_empty() {
                    let path = std::path::PathBuf::from(&text);
                    let list = s.list_mut(key);
                    if !list.contains(&path) {
                        list.push(path);
                    }
                    s.settings.save();
                    s.builds = engine::builds(&s.settings);
                    s.rescan();
                }
            }
            Field::Setting(key) => {
                let paths = |v: &str| -> Vec<std::path::PathBuf> {
                    v.split(';')
                        .map(str::trim)
                        .filter(|p| !p.is_empty())
                        .map(std::path::PathBuf::from)
                        .collect()
                };
                match key {
                    "preset_dir" => s.settings.preset_dir = std::path::PathBuf::from(&text),
                    "llama_dirs" => s.settings.llama_dirs = paths(&text),
                    "model_dirs" => s.settings.model_dirs = paths(&text),
                    "forks" => s.settings.forks = paths(&text),
                    "port" => {
                        if let Ok(p) = text.parse() {
                            s.settings.port = p;
                        }
                    }
                    "sysone_port" => {
                        if let Ok(p) = text.parse() {
                            s.settings.sysone_port = p;
                        }
                    }
                    "sysone_threads" => s.settings.sysone_threads = text.parse().unwrap_or(0),
                    "accent" => {
                        s.settings.accent =
                            u32::from_str_radix(text.trim_start_matches('#'), 16).ok();
                    }
                    _ => {}
                }
                s.settings.save();
                s.builds = engine::builds(&s.settings);
                let kind = s.kind;
                s.build = s.builds.iter().find(|b| b.kind == kind).cloned();
                s.rescan();
                if !s.models.contains(&s.model) {
                    s.model = s.models.first().cloned().unwrap_or_default();
                }
                self.theme = Theme::system(s.settings.accent, s.settings.dark);
            }
        }
    }

    /// A key cut from the same paper: solid face, hard offset shadow, and it goes down
    /// into its shadow when pressed.
    fn key(
        &self,
        id: &'static str,
        label: impl Into<SharedString>,
        primary: bool,
        able: bool,
        cx: &mut Context<Self>,
        on_click: impl Fn(&mut Sheet, &mut Context<Sheet>) + 'static,
    ) -> impl IntoElement {
        let t = self.theme;
        let drop = px(2.0);
        div()
            .id(id)
            .relative()
            .opacity(if able { 1.0 } else { 0.4 })
            .when(able, |d| {
                d.child(
                    div()
                        .absolute()
                        .left(drop)
                        .top(drop)
                        .right(-drop)
                        .bottom(-drop)
                        .rounded(px(3.0))
                        .bg(rgb(theme::tint(t.bg, 0x000000, 0.45))),
                )
            })
            .child(
                div()
                    .relative()
                    .flex()
                    .items_center()
                    .justify_center()
                    .px(px(10.0))
                    .py(px(4.0))
                    .rounded(px(3.0))
                    .border_1()
                    .text_size(px(12.0))
                    .when(primary, |d| {
                        d.bg(rgb(t.accent)).border_color(rgb(t.accent)).text_color(rgb(t.bg))
                    })
                    .when(!primary, |d| {
                        d.bg(rgb(t.key_face(false)))
                            .border_color(rgb(t.key_edge()))
                            .text_color(rgb(t.text))
                    })
                    .child(label.into()),
            )
            .when(able, |d| {
                d.on_click(cx.listener(move |this, _, _, cx| {
                    on_click(this, cx);
                    cx.notify();
                }))
            })
    }

    // --- the three pages ---------------------------------------------------

    /// What is running, where, and on what. Read first, tweak later.
    fn server_page(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let t = self.theme;
        let (kind, build, running, port, prefill, adopted, builds, cache) = {
            let s = self.state.borrow();
            (
                s.kind,
                s.build.clone(),
                s.server.running(),
                s.settings.port,
                s.server.prefill,
                matches!(s.server.state, State::Adopted(_) | State::Busy),
                s.builds_here().len(),
                s.settings.prompt_cache,
            )
        };
        let build_name = build.as_ref().map(|b| b.name.clone()).unwrap_or_else(|| "none".into());

        let mut col = div().flex().flex_col();
        if build.is_none() {
            col = col.child(
                div()
                    .text_color(rgb(t.warn))
                    .text_size(px(12.0))
                    .pb(px(4.0))
                    .child(format!("{} no {} binary found", icon::WARNING, kind.label())),
            );
        }
        col.child(self.fact("engine", kind.label()))
            .child(if builds > 1 {
                self.choice("build", "build", build_name, cx, move |this, _| {
                    let mut s = this.state.borrow_mut();
                    let here = s.builds_here();
                    let at = s.build.as_ref().map(|b| b.path.clone());
                    let i = here.iter().position(|b| Some(&b.path) == at.as_ref()).unwrap_or(0);
                    let next = here[(i + 1) % here.len()].clone();
                    s.use_build(next);
                })
                .into_any_element()
            } else {
                self.fact("build", build_name).into_any_element()
            })
            .child(self.fact("endpoint", format!("127.0.0.1:{port}")))
            .child(self.choice(
                "prompt_cache",
                "prompt cache",
                if cache { "on" } else { "off" },
                cx,
                move |this, _| {
                    let mut s = this.state.borrow_mut();
                    s.settings.prompt_cache = !s.settings.prompt_cache;
                    s.settings.save();
                    s.restart_if_running();
                },
            ))
            .child(self.fact(
                "prefill",
                if prefill > 0.0 { format!("{prefill:.0} tok/s") } else { "-".into() },
            ))
            .children(running.then(|| self.gauges()))
            .children(adopted.then(|| {
                div().pt(px(4.0)).text_size(px(11.0)).opacity(0.55).child(
                    "Something else already answers on this port. It was not started here, so it is left alone.",
                )
            }))
            .child(self.harness_row(cx))
            .child(self.decision_line(cx))
            .into_any_element()
    }

    /// Point an agent harness at this server: its address, the name the server answers
    /// to, and the context it was started with, written into the harness's own file.
    fn harness_row(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        let mut row = div()
            .flex()
            .items_center()
            .gap(px(6.0))
            .pt(px(8.0))
            .child(div().text_size(px(11.0)).opacity(0.55).child("use in"));
        for (i, h) in harness::ALL.into_iter().enumerate() {
            let able = harness::installed(&h);
            row = row.child(
                div()
                    .id(("harness", i))
                    .px(px(6.0))
                    .py(px(1.0))
                    .rounded(px(3.0))
                    .text_size(px(11.0))
                    .bg(rgb(t.key_face(false)))
                    .border_1()
                    .border_color(rgb(t.key_edge()))
                    .opacity(if able { 1.0 } else { 0.4 })
                    .child(h.label)
                    .when(able, |d| {
                        d.on_click(cx.listener(move |this, _, _, cx| {
                            let mut s = this.state.borrow_mut();
                            let target = s.target();
                            match harness::apply(&h, &target) {
                                Ok(note) => s.say(format!("{}: {note}", h.label)),
                                Err(e) => s.say(format!("{}: {e}", h.label)),
                            }
                            drop(s);
                            cx.notify();
                        }))
                    }),
            );
        }
        row
    }

    /// On the Server page the decision model is a line: is it up, and which one. Its
    /// settings are a page of their own, because they have nothing to do with the chat
    /// server's - a different binary, a different port, a different kind of model.
    fn decision_line(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        let (state, model, running, port) = {
            let s = self.state.borrow();
            (
                s.decision.state.clone(),
                s.settings.sysone_model.clone(),
                s.decision.running(),
                s.settings.sysone_port,
            )
        };
        let name = model
            .as_ref()
            .map(|p| preset::middle(&preset::file_name(p), 22))
            .unwrap_or_else(|| "not set".into());
        div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .pt(px(6.0))
            .child(div().h(px(1.0)).bg(rgb(t.rule())))
            .child(
                div()
                    .id("decision-line")
                    .flex()
                    .justify_between()
                    .items_center()
                    .py(px(2.0))
                    .px(px(4.0))
                    .rounded(px(6.0))
                    .text_size(px(12.0))
                    .hover(|s| s.bg(rgb(theme::tint(t.bg, t.text, 0.04))))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.tab = Tab::Decision;
                        cx.notify();
                    }))
                    .child(div().opacity(0.55).child("decision"))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(div().opacity(0.6).text_size(px(11.0)).child(name))
                            .child(div().size(px(6.0)).rounded_full().bg(rgb(Sheet::tone(&t, &state))))
                            .child(div().opacity(0.8).text_size(px(11.0)).child(if running {
                                format!(":{port}")
                            } else {
                                Sheet::status_text(&state, 0.0)
                            })),
                    ),
            )
    }

    /// Everything the decision model has of its own. It shares the llama-server binary
    /// with llama.cpp and nothing else: its own build, because only recent ones know
    /// these architectures, and its own layer count, because the card is usually full.
    fn decision_page(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let t = self.theme;
        let (state, model, ngl, port, threads, running, build, builds) = {
            let s = self.state.borrow();
            (
                s.decision.state.clone(),
                s.settings.sysone_model.clone(),
                s.settings.sysone_ngl,
                s.settings.sysone_port,
                s.settings.sysone_threads,
                s.decision.running(),
                s.sysone_build(),
                s.builds.iter().filter(|b| b.kind == Kind::LlamaCpp).count(),
            )
        };
        let size = model
            .as_ref()
            .and_then(|p| std::fs::metadata(p).ok())
            .map(|m| preset::human_size(m.len()))
            .unwrap_or_else(|| "missing".into());
        let name = model
            .as_ref()
            .map(|p| preset::middle(&preset::file_name(p), 26))
            .unwrap_or_else(|| "none".into());
        let build_name: SharedString = build
            .as_ref()
            .map(|b| b.name.clone())
            .unwrap_or_else(|| "no build".into())
            .into();
        let _ = running;

        div()
            .flex()
            .flex_col()
            .child(self.fact("state", Sheet::status_text(&state, 0.0)))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(div().h(px(1.0)).bg(rgb(t.rule())))
                    .child(
                        div()
                            .id("dec-model")
                            .flex()
                            .justify_between()
                            .gap_3()
                            .py(px(2.0))
                            .px(px(4.0))
                            .rounded(px(6.0))
                            .text_size(px(12.0))
                            .hover(|s| s.bg(rgb(theme::tint(t.bg, t.text, 0.04))))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.state.borrow_mut().browse(Pick::SysoneModel);
                                cx.notify();
                            }))
                            .child(div().opacity(0.85).child("model"))
                            .child(div().text_color(rgb(t.accent)).child(name)),
                    ),
            )
            .child(self.fact("size", size))
            .child(self.choice("dec-build", "build", build_name, cx, move |this, _| {
                let mut s = this.state.borrow_mut();
                let here: Vec<_> = s.builds.iter().filter(|b| b.kind == Kind::LlamaCpp).cloned().collect();
                if here.len() > 1 {
                    let at = s.sysone_build().map(|b| b.path);
                    let i = here.iter().position(|b| Some(&b.path) == at.as_ref()).unwrap_or(0);
                    s.settings.sysone_build = Some(here[(i + 1) % here.len()].path.clone());
                    s.settings.save();
                    if s.decision.running() {
                        s.decision.stop();
                        s.start_decision();
                    }
                }
            }))
            .child(self.choice(
                "dec-ngl",
                "layers",
                if ngl == 0 { "cpu" } else { "gpu" },
                cx,
                move |this, _| {
                    let mut s = this.state.borrow_mut();
                    s.settings.sysone_ngl = if s.settings.sysone_ngl == 0 { -1 } else { 0 };
                    s.settings.save();
                    if s.decision.running() {
                        s.decision.stop();
                        s.start_decision();
                    }
                },
            ))
            .child(self.edit_row(
                "dec-port",
                "port",
                port.to_string(),
                Field::Setting("sysone_port"),
                cx,
            ))
            .child(self.edit_row(
                "dec-threads",
                "threads",
                if threads == 0 { String::new() } else { threads.to_string() },
                Field::Setting("sysone_threads"),
                cx,
            ))
            .child(self.fact("endpoint", format!("127.0.0.1:{port}/v1/systemone")))
            // no keys of its own: the footer is about whatever page is open
            .child(
                div()
                    .pt(px(6.0))
                    .text_size(px(10.0))
                    .opacity(0.45)
                    .child(if builds == 0 {
                        "no llama.cpp build: a decision model runs on the same server".to_string()
                    } else {
                        "a state and a question in, option probabilities out: one forward pass, no tokens".to_string()
                    }),
            )
            .into_any_element()
    }

    /// Every model this engine can be asked for, and which one is loaded.
    fn model_page(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let t = self.theme;
        let (models, current, strata) = {
            let s = self.state.borrow();
            (s.models.clone(), s.model.clone(), s.kind == Kind::Strata)
        };
        if models.is_empty() {
            return div()
                .text_size(px(12.0))
                .opacity(0.55)
                .child("No model here. Settings says where to look.")
                .into_any_element();
        }
        let mut list = div().flex().flex_col().gap(px(1.0));
        for (i, m) in models.into_iter().enumerate() {
            let is_current = m == current;
            let name = m.clone();
            let detail = strata
                .then(|| preset::model_file(&m))
                .flatten()
                .map(|(p, s)| format!("{} · {}", preset::middle(&preset::file_name(&p), 30), preset::human_size(s)));
            list = list.child(
                div()
                    .id(("model", i))
                    .flex()
                    .flex_col()
                    .px(px(4.0))
                    .py(px(2.0))
                    .rounded(px(6.0))
                    .when(is_current, |d| d.bg(rgb(theme::tint(t.bg, t.text, 0.06))))
                    .hover(|s| s.bg(rgb(theme::tint(t.bg, t.text, 0.04))))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let mut s = this.state.borrow_mut();
                        s.model = name.clone();
                        s.restart_if_running();
                        drop(s);
                        cx.notify();
                    }))
                    .child(
                        div()
                            .flex()
                            .gap(px(6.0))
                            .text_size(px(12.0))
                            .text_color(if is_current { rgb(t.accent) } else { rgb(t.text) })
                            .child(if is_current { icon::CHECK } else { " " })
                            .child(m),
                    )
                    .children(detail.map(|d| {
                        div().pl(px(18.0)).text_size(px(10.0)).opacity(0.45).child(d)
                    })),
            );
        }
        // What is on disk but has no preset yet: one line a model, under its folder.
        let found = { self.state.borrow().found.len() };
        if found > 0 {
            let groups: Vec<(String, Vec<(usize, String, String)>)> = {
                let s = self.state.borrow();
                let mut g: Vec<(String, Vec<(usize, String, String)>)> = Vec::new();
                for (i, f) in s.found.iter().enumerate() {
                    let name = preset::found_label(&f.path);
                    let size = preset::human_size(f.size);
                    match g.iter_mut().find(|(k, _)| *k == f.group) {
                        Some((_, v)) => v.push((i, name, size)),
                        None => g.push((f.group.clone(), vec![(i, name, size)])),
                    }
                }
                g
            };
            for (group, items) in groups {
                let open = self.open_groups.contains(&group);
                let count = items.len();
                let key = group.clone();
                list = list.child(
                    div()
                        .id(gpui::SharedString::from(format!("g-{group}")))
                        .flex()
                        .justify_between()
                        .px(px(4.0))
                        .py(px(2.0))
                        .mt(px(4.0))
                        .text_size(px(11.0))
                        .opacity(0.55)
                        .hover(|s| s.opacity(0.9))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if !this.open_groups.remove(&key) {
                                this.open_groups.insert(key.clone());
                            }
                            cx.notify();
                        }))
                        .child(format!("{} {group}", if open { "-" } else { "+" }))
                        .child(count.to_string()),
                );
                if !open {
                    continue;
                }
                for (i, name, size) in items {
                    list = list.child(
                        div()
                            .id(("found", i))
                            .flex()
                            .justify_between()
                            .gap_2()
                            .pl(px(14.0))
                            .pr(px(4.0))
                            .py(px(1.0))
                            .rounded(px(6.0))
                            .text_size(px(11.0))
                            .opacity(0.8)
                            .hover(|s| s.bg(rgb(theme::tint(t.bg, t.text, 0.04))))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let mut s = this.state.borrow_mut();
                                let Some(f) = s.found.get(i) else { return };
                                let like = s.models.first().cloned();
                                let slug = preset::create(&f.path.clone(), like.as_deref());
                                s.rescan();
                                s.model = slug.clone();
                                s.say(format!("preset strata-{slug}.toml written"));
                                s.restart_if_running();
                                drop(s);
                                cx.notify();
                            }))
                            .child(name)
                            .child(div().opacity(0.6).child(size)),
                    );
                }
            }
        }
        div()
            .id("models")
            .size_full()
            .overflow_y_scroll()
            .child(list)
            .into_any_element()
    }

    /// The panel's own settings, so none of them needs the file opened.
    /// What the server said, newest last. The panel keeps the last few hundred lines of
    /// each, which is what makes a failed load readable after the fact.
    fn log_page(&mut self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let t = self.theme;
        let (lines, has_decision) = {
            let s = self.state.borrow();
            let from = if self.log_decision { &s.decision } else { &s.server };
            (from.log.clone(), s.settings.sysone_model.is_some())
        };
        let mut head = div().flex().gap(px(4.0)).pb(px(4.0));
        if has_decision {
            for (i, (label, decision)) in [("chat", false), ("decision", true)].iter().enumerate() {
                let d = *decision;
                head = head.child(self.index_tab(("logsrc", i), *label, self.log_decision == d, cx, move |this, _| {
                    this.log_decision = d;
                }));
            }
        }
        let body = if lines.is_empty() {
            div()
                .text_size(px(11.0))
                .opacity(0.4)
                .child("nothing yet: the log starts when the server does")
                .into_any_element()
        } else {
            // a log is read at its end: follow it down while new lines arrive
            if lines.len() != self.log_seen {
                self.log_seen = lines.len();
                self.log_scroll.scroll_to_bottom();
            }
            div()
                .id("log")
                .size_full()
                .overflow_y_scroll()
                .track_scroll(&self.log_scroll)
                .flex()
                .flex_col()
                .text_size(px(10.0))
                .opacity(0.75)
                .children(lines.into_iter().map(|l| {
                    let urgent = l.contains("rror") || l.contains("warning");
                    div()
                        .when(urgent, |d| d.text_color(rgb(t.warn)))
                        .child(l)
                }))
                .into_any_element()
        };
        div().flex().flex_col().size_full().child(head).child(body).into_any_element()
    }

    /// The panel's own settings, so none of them needs a file opened. A list is one
    /// row an entry, each with the mark that takes it off the page, under a header that
    /// adds to it - by hand or through Explorer, which takes several at a time.
    fn settings_page(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let t = self.theme;
        let (scalars, lists, dark) = {
            let s = self.state.borrow();
            (
                [
                    ("preset_dir", s.settings.preset_dir.display().to_string()),
                    ("port", s.settings.port.to_string()),
                    (
                        "accent",
                        s.settings
                            .accent
                            .map(|a| format!("#{a:06x}"))
                            .unwrap_or_else(|| "system".into()),
                    ),
                ],
                [
                    ("llama_dirs", Pick::LlamaDir, s.settings.llama_dirs.clone()),
                    ("model_dirs", Pick::ModelDir, s.model_dirs()),
                    ("forks", Pick::Fork, s.settings.forks.clone()),
                ],
                s.settings.dark,
            )
        };
        let guessing = self.state.borrow().settings.model_dirs.is_empty();
        let login = settings::start_on_login();
        let theme_now = match dark {
            None => "system",
            Some(true) => "dark",
            Some(false) => "light",
        };

        let mut col = div().flex().flex_col();
        for (key, value) in scalars {
            col = col.child(self.edit_row(key, key, value, Field::Setting(key), cx));
        }

        for (key, what, entries) in lists {
            let small_key = |id: String, label: &'static str| {
                div()
                    .id(gpui::SharedString::from(id))
                    .px(px(5.0))
                    .py(px(1.0))
                    .rounded(px(3.0))
                    .text_size(px(10.0))
                    .bg(rgb(t.key_face(false)))
                    .border_1()
                    .border_color(rgb(t.key_edge()))
                    .child(label)
            };
            col = col
                .child(div().h(px(1.0)).bg(rgb(t.rule())))
                .child(
                    div()
                        .flex()
                        .justify_between()
                        .items_center()
                        .py(px(2.0))
                        .px(px(4.0))
                        .text_size(px(12.0))
                        .child(div().opacity(0.85).child(key))
                        .child(
                            div()
                                .flex()
                                .gap(px(4.0))
                                .child(small_key(format!("type-{key}"), "type").on_click(
                                    cx.listener(move |this, _, window, cx| {
                                        let focus = cx.focus_handle();
                                        focus.focus(window);
                                        this.editing = Some(Editing {
                                            field: Field::Append(key),
                                            buffer: String::new(),
                                            focus,
                                            fresh: false,
                                        });
                                        cx.notify();
                                    }),
                                ))
                                .child(small_key(format!("browse-{key}"), "browse").on_click(
                                    cx.listener(move |this, _, _, cx| {
                                        this.state.borrow_mut().browse(what);
                                        cx.notify();
                                    }),
                                )),
                        ),
                );

            for (i, entry) in entries.iter().enumerate() {
                let shown = preset::middle(&entry.display().to_string(), 30);
                col = col.child(
                    div()
                        .flex()
                        .justify_between()
                        .items_center()
                        .gap(px(4.0))
                        .pl(px(12.0))
                        .pr(px(4.0))
                        .py(px(1.0))
                        .text_size(px(11.0))
                        .child(div().opacity(if guessing && key == "model_dirs" { 0.4 } else { 0.7 }).child(shown))
                        .child(
                            div()
                                .id(gpui::SharedString::from(format!("drop-{key}-{i}")))
                                .px(px(4.0))
                                .rounded(px(3.0))
                                .opacity(0.35)
                                .hover(|s| s.opacity(1.0).bg(rgb(theme::tint(t.bg, t.text, 0.12))))
                                .child(icon::REMOVE)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.state.borrow_mut().drop_from(key, i);
                                    cx.notify();
                                })),
                        ),
                );
            }

            // the row being typed into, when this is the list it belongs to
            if self.editing.as_ref().is_some_and(|e| e.field == Field::Append(key)) {
                col = col.child(
                    div()
                        .pl(px(12.0))
                        .child(self.edit_row("append", "add", String::new(), Field::Append(key), cx)),
                );
            }
            if entries.is_empty() {
                col = col.child(
                    div()
                        .pl(px(12.0))
                        .py(px(1.0))
                        .text_size(px(11.0))
                        .opacity(0.3)
                        .child("none"),
                );
            } else if guessing && key == "model_dirs" {
                col = col.child(
                    div()
                        .pl(px(12.0))
                        .text_size(px(10.0))
                        .opacity(0.4)
                        .child("guessed from the presets; adding one takes over"),
                );
            }
        }

        col.child(self.choice("theme", "theme", theme_now, cx, move |this, _| {
            let mut s = this.state.borrow_mut();
            s.settings.dark = match s.settings.dark {
                None => Some(true),
                Some(true) => Some(false),
                Some(false) => None,
            };
            s.settings.save();
            this.theme = Theme::system(s.settings.accent, s.settings.dark);
        }))
        .child(self.choice(
            "login",
            "start on login",
            if login { "on" } else { "off" },
            cx,
            move |_, _| {
                settings::set_start_on_login(!login).ok();
            },
        ))
        .into_any_element()
    }


    /// The knobs. For RustingStrata they are its preset, which is also what the command
    /// line reads; for llama.cpp they are the model's section of models.ini.
    fn tuning_page(&self, cx: &mut Context<Self>) -> gpui::AnyElement {
        let (kind, model, dir) = {
            let s = self.state.borrow();
            (s.kind, s.model.clone(), s.settings.preset_dir.clone())
        };
        match kind {
            Kind::Strata => {
                let ctx: u32 = preset::get(&model, "ctx").and_then(|v| v.parse().ok()).unwrap_or(4096);
                let kv = preset::get(&model, "kv").unwrap_or_else(|| "f16".into());
                let (m1, m2, kv_now) = (model.clone(), model.clone(), kv.clone());
                let mut col = div()
                    .flex()
                    .flex_col()
                    .child(self.choice("ctx", "context", ctx.to_string(), cx, move |this, _| {
                        let i = CTX_CHOICES.iter().position(|c| *c == ctx).unwrap_or(0);
                        preset::set(&m1, "ctx", &CTX_CHOICES[(i + 1) % CTX_CHOICES.len()].to_string());
                        this.state.borrow_mut().restart_if_running();
                    }))
                    .child(self.choice("kv", "kv cache", kv, cx, move |this, _| {
                        let i = KV_CHOICES.iter().position(|k| *k == kv_now).unwrap_or(0);
                        preset::set(&m2, "kv", &format!("\"{}\"", KV_CHOICES[(i + 1) % KV_CHOICES.len()]));
                        this.state.borrow_mut().restart_if_running();
                    }));
                for (k, v) in preset::entries(&model) {
                    if matches!(k.as_str(), "ctx" | "kv" | "model") {
                        continue;
                    }
                    let id = self.row_id(&k);
                    col = col.child(self.edit_row(id, k.clone(), v, Field::Preset(k), cx));
                }
                col.into_any_element()
            }
            Kind::LlamaCpp => {
                let (own, shared) = engine::ini_entries(&dir.join("models.ini"), &model);
                let has_lora = own.iter().any(|(k, _)| k == "lora");
                let mut col = div().flex().flex_col();
                for (k, v) in own {
                    if k == "model" || k == "mmproj" {
                        col = col.child(self.fact(k, v));
                        continue;
                    }
                    let id = self.row_id(&format!("ini-{k}"));
                    col = col.child(self.edit_row(id, k.clone(), v, Field::Ini(k), cx));
                }
                // An adapter is a row even when the key is not in the file yet: one that
                // appeared only once set would mean opening models.ini to set it. Once
                // it is there it is an ordinary row, so a path can also be typed, and
                // emptying it takes the adapter off.
                if !has_lora {
                    let t = self.theme;
                    col = col.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .child(div().h(px(1.0)).bg(rgb(t.rule())))
                            .child(
                                div()
                                    .id("ini-lora-none")
                                    .flex()
                                    .justify_between()
                                    .gap_3()
                                    .py(px(2.0))
                                    .px(px(4.0))
                                    .rounded(px(6.0))
                                    .text_size(px(12.0))
                                    .hover(|s| s.bg(rgb(theme::tint(t.bg, t.text, 0.04))))
                                    .when_some(help::for_key("lora"), |d, text| {
                                        d.tooltip(move |_, cx| {
                                            cx.new(|_| Tip { text: text.into(), theme: t }).into()
                                        })
                                    })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.state.borrow_mut().browse(Pick::Lora);
                                        cx.notify();
                                    }))
                                    .child(div().opacity(0.85).child("lora"))
                                    .child(div().opacity(0.5).child("none")),
                            ),
                    );
                }
                // The [*] block is every model's: editing one of these here would change
                // them all, so they are shown as what they are and left alone.
                if !shared.is_empty() {
                    col = col.child(
                        div()
                            .pt(px(6.0))
                            .text_size(px(10.0))
                            .opacity(0.4)
                            .child("inherited from [*], shared by every model"),
                    );
                    for (k, v) in shared {
                        col = col.child(div().opacity(0.6).child(self.fact(k, v)));
                    }
                }
                col.into_any_element()
            }
            Kind::Ollama | Kind::SystemOne => div()
                .text_size(px(12.0))
                .opacity(0.55)
                .child("ollama keeps a model's settings in its own Modelfile; there is nothing to set here.")
                .into_any_element(),
        }
    }
}

impl Render for Sheet {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        let (state, rate, running, model, kind, build, strata, kinds) = {
            let s = self.state.borrow();
            (
                s.server.state.clone(),
                s.server.rate,
                s.server.running(),
                s.model.clone(),
                s.kind,
                s.build.clone(),
                s.kind == Kind::Strata,
                s.kinds_here().len(),
            )
        };
        let tone = Sheet::tone(&t, &state);
        // The keys act on the server the page is about, so there are never two Starts
        // on screen meaning different things.
        let on_decision = self.tab == Tab::Decision;
        let (key_running, key_can_start) = {
            let s = self.state.borrow();
            if on_decision {
                (
                    s.decision.running(),
                    s.sysone_build().is_some() && s.settings.sysone_model.is_some(),
                )
            } else {
                (s.server.running(), s.build.is_some() && !s.model.is_empty())
            }
        };
        // What just happened, for a few seconds, wherever it happened.
        let note = {
            let s = self.state.borrow();
            s.note
                .as_ref()
                .filter(|(_, at)| at.elapsed() < Duration::from_secs(6))
                .map(|(what, _)| what.clone())
        };
        let page = match self.tab {
            Tab::Server => self.server_page(cx),
            Tab::Model => self.model_page(cx),
            Tab::Tuning => self.tuning_page(cx),
            Tab::Decision => self.decision_page(cx),
            Tab::Settings => self.settings_page(cx),
            Tab::Log => self.log_page(cx),
        };
        let tabs = [
            (Tab::Server, "Server"),
            (Tab::Model, "Model"),
            (Tab::Tuning, "Tuning"),
            (Tab::Decision, "Decision"),
            (Tab::Settings, "Settings"),
            (Tab::Log, "Log"),
        ];
        let mut tab_row = div().flex().flex_wrap().gap(px(4.0)).pb(px(4.0));
        for (i, (tab, label)) in tabs.into_iter().enumerate() {
            let current = self.tab == tab;
            tab_row = tab_row.child(self.index_tab(("tab", i), label, current, cx, move |this, _| {
                this.tab = tab;
            }));
        }

        div()
            .size_full()
            .bg(rgb(t.bg))
            .font_family(FONT)
            .text_size(px(13.0))
            .text_color(rgb(t.text))
            .p(px(12.0))
            .pt(px(20.0))
            .child(
                div()
                    .relative()
                    .size_full()
                    .child(
                        div()
                            .absolute()
                            .left(px(3.0))
                            .top(px(3.0))
                            .right(px(-3.0))
                            .bottom(px(-3.0))
                            .rounded(px(3.0))
                            .bg(rgb(theme::tint(t.bg, 0x000000, 0.45))),
                    )
                    // the engine on an index tab above the sheet; a click takes the next
                    .child(
                        div()
                            .id("engine")
                            .absolute()
                            .left(px(12.0))
                            .top(px(-14.0))
                            .px(px(8.0))
                            .py(px(1.0))
                            .rounded(px(3.0))
                            .bg(rgb(tone))
                            .text_size(px(11.0))
                            .font_weight(FontWeight::BOLD)
                            .text_color(rgb(t.bg))
                            .child(kind.label())
                            .when(kinds > 1, |d| {
                                d.on_click(cx.listener(move |this, _, _, cx| {
                                    let mut s = this.state.borrow_mut();
                                    let here = s.kinds_here();
                                    let i = here.iter().position(|k| *k == s.kind).unwrap_or(0);
                                    let next = here[(i + 1) % here.len()];
                                    s.use_kind(next);
                                    drop(s);
                                    cx.notify();
                                }))
                            }),
                    )
                    .child(
                        div()
                            .relative()
                            .size_full()
                            .rounded(px(3.0))
                            .bg(rgb(t.paper()))
                            .border_1()
                            .border_color(rgb(t.edge()))
                            .p(px(8.0))
                            .flex()
                            .flex_col()
                            .gap(px(3.0))
                            .child(
                                div()
                                    .flex()
                                    .justify_between()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .font_weight(FontWeight::BOLD)
                                            .opacity(if running { 1.0 } else { 0.6 })
                                            .overflow_hidden()
                                            // a preset made from a file name can be far
                                            // wider than the sheet
                                            .child(preset::middle(&model, 26)),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(6.0))
                                            .flex_none()
                                            .child(
                                                div()
                                                    .text_size(px(12.0))
                                                    .text_color(if running {
                                                        rgb(tone)
                                                    } else {
                                                        rgb(t.text)
                                                    })
                                                    .opacity(if running { 0.95 } else { 0.5 })
                                                    .child(Sheet::status_text(&state, rate)),
                                            )
                                            // put the sheet away; the icon brings it back
                                            .child(
                                                div()
                                                    .id("hide")
                                                    .px(px(5.0))
                                                    .rounded(px(3.0))
                                                    .text_size(px(11.0))
                                                    .opacity(0.5)
                                                    .hover(|s| {
                                                        s.opacity(1.0)
                                                            .bg(rgb(theme::tint(t.bg, t.text, 0.12)))
                                                    })
                                                    .child(icon::MINUS)
                                                    .on_click(cx.listener(|_, _, window, _| {
                                                        window.remove_window();
                                                    })),
                                            ),
                                    ),
                            )
                            .child(tab_row)
                            .child(div().id("page").flex_1().overflow_y_scroll().child(page))
                            .child(
                                div()
                                    .flex()
                                    .gap(px(8.0))
                                    .pt(px(4.0))
                                    .child(self.key(
                                        "startstop",
                                        if key_running { "Stop" } else { "Start" },
                                        !key_running,
                                        key_running || key_can_start,
                                        cx,
                                        |this, _| {
                                            let decision = this.tab == Tab::Decision;
                                            let mut s = this.state.borrow_mut();
                                            match (decision, s.decision.running(), s.server.running()) {
                                                (true, true, _) => s.decision.stop(),
                                                (true, false, _) => s.start_decision(),
                                                (false, _, true) => s.server.stop(),
                                                (false, _, false) => s.start(),
                                            }
                                        },
                                    ))
                                    .child(self.key(
                                        "calibrate",
                                        format!("{} Calibrate", icon::REFRESH),
                                        false,
                                        !on_decision && !running && strata && build.is_some(),
                                        cx,
                                        |this, _| {
                                            let mut s = this.state.borrow_mut();
                                            let (b, m) = (s.build.clone(), s.model.clone());
                                            if let Some(b) = b {
                                                s.server.calibrate(&b, &m);
                                            }
                                        },
                                    ))
                                    .child(self.key(
                                        "chat",
                                        if on_decision { "Log" } else { "Chat" },
                                        false,
                                        if on_decision { true } else { running },
                                        cx,
                                        |this, _| {
                                            if this.tab == Tab::Decision {
                                                this.log_decision = true;
                                                this.tab = Tab::Log;
                                                return;
                                            }
                                            let port = this.state.borrow().settings.port;
                                            open_url(&format!("http://127.0.0.1:{port}/"));
                                        },
                                    )),
                            )
                            .children(note.map(|n| {
                                div()
                                    .pt(px(6.0))
                                    .text_size(px(10.0))
                                    .opacity(0.55)
                                    .child(n)
                            }))
                    ),
            )
    }
}

/// What a row says about itself when the pointer rests on it.
struct Tip {
    text: SharedString,
    theme: Theme,
}

impl Render for Tip {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        div()
            .max_w(px(260.0))
            .p(px(6.0))
            .rounded(px(3.0))
            .bg(rgb(t.paper()))
            .border_1()
            .border_color(rgb(t.edge()))
            .font_family(FONT)
            .text_size(px(11.0))
            .text_color(rgb(t.text))
            .child(self.text.clone())
    }
}

/// gpui ends the application with its last window, which for a tray tool is the moment
/// you look away from the flyout. This one is never shown and never closed, so the icon
/// stays in the tray and the server keeps running.
struct Keeper;

impl Render for Keeper {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

fn keep_alive(cx: &mut App) {
    cx.open_window(
        WindowOptions {
            show: false,
            focus: false,
            kind: WindowKind::PopUp,
            titlebar: None,
            is_resizable: false,
            is_minimizable: false,
            window_bounds: Some(WindowBounds::Windowed(Bounds {
                origin: point(px(-4000.0), px(-4000.0)),
                size: size(px(1.0), px(1.0)),
            })),
            ..Default::default()
        },
        |_, cx| cx.new(|_| Keeper),
    )
    .ok();
}

fn open_url(url: &str) {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("cmd")
        .args(["/C", "start", "", url])
        .creation_flags(0x0800_0000)
        .spawn()
        .ok();
}

/// Above the notification area, where a tray tool's flyout belongs.
fn flyout_bounds(cx: &mut App) -> Bounds<gpui::Pixels> {
    let (w, h) = (px(FLYOUT.0), px(FLYOUT.1));
    let screen = cx
        .primary_display()
        .map(|d| d.bounds().size)
        .unwrap_or_else(|| size(px(1920.0), px(1080.0)));
    Bounds {
        origin: point(screen.width - w - px(12.0), screen.height - h - px(56.0)),
        size: size(w, h),
    }
}

fn open_flyout(cx: &mut App, state: Rc<RefCell<AppState>>) {
    if let Some(existing) = state.borrow().window {
        existing.update(cx, |_, window, _| window.activate_window()).ok();
        return;
    }
    let bounds = flyout_bounds(cx);
    let st = state.clone();
    if let Ok(handle) = cx.open_window(
        WindowOptions {
            focus: true,
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: None,
            is_resizable: false,
            is_minimizable: false,
            app_id: Some("io.github.syjohnm.local-ai-server".into()),
            ..Default::default()
        },
        move |window, cx| {
            taskbar::keep_out_of_taskbar(window);
            cx.new(|_| Sheet::new(st))
        },
    ) {
        let mut s = state.borrow_mut();
        s.window = Some(handle);
        s.opened_at = Some(Instant::now());
    }
}

fn main() {
    Application::new().run(|cx: &mut App| {
        let settings = Settings::load();
        let builds = engine::builds(&settings);
        // What was in use last time, when its binary is still there; otherwise the first
        // engine this machine has.
        let kind = Kind::from_str(&settings.engine)
            .filter(|k| builds.iter().any(|b| b.kind == *k))
            .or_else(|| builds.first().map(|b| b.kind))
            .unwrap_or(Kind::Strata);
        let build = settings
            .build
            .as_ref()
            .and_then(|p| builds.iter().find(|b| &b.path == p).cloned())
            .or_else(|| builds.iter().find(|b| b.kind == kind).cloned());
        let models = engine::models(kind, &settings);
        let state = Rc::new(RefCell::new(AppState {
            server: Server::new(settings.port),
            decision: Server::new(settings.sysone_port),
            probe: stats::Probe::new(),
            window: None,
            opened_at: None,
            model: models.first().cloned().unwrap_or_default(),
            kind,
            builds,
            build,
            models,
            found: Vec::new(),
            note: None,
            picked: std::sync::mpsc::channel(),
            settings,
        }));

        state.borrow_mut().rescan();

        keep_alive(cx);

        // Started by hand: show the sheet. Started by the Run key at login: stay in the
        // tray and say nothing, which is what a login item should do.
        if !std::env::args().any(|a| a == "--background") {
            open_flyout(cx, state.clone());
        }

        let st = state.clone();
        cx.on_window_closed(move |_| {
            let mut s = st.borrow_mut();
            s.window = None;
            s.opened_at = None;
        })
        .detach();

        let mut tray = tray::Tray::new();
        let st = state.clone();
        cx.spawn(async move |cx| loop {
            Timer::after(Duration::from_millis(250)).await;

            let (tooltip, color, pose, uneaten, running) = {
                let mut s = st.borrow_mut();
                s.server.tick();
                s.decision.tick();
                s.take_picked();
                let pid = s.server.pid().unwrap_or(0);
                s.probe.watch(pid);
                let reading = s.server.reading;
                let detail = match reading {
                    Some(p) => format!("reading {}% · {:.0} tok/s", (p * 100.0).round(), s.server.prefill),
                    None => Sheet::status_text(&s.server.state, s.server.rate),
                };
                // the decision model is named too when it is up: it is the other half
                // of what the tray is watching
                let line = match s.decision.running() {
                    true => format!("{} · {}
+ decision: {}", s.model, detail, s.settings.sysone_port),
                    false => format!("{} · {}", s.model, detail),
                };
                (
                    line,
                    tray::color_for(&s.server.state),
                    tray::pose_for(&s.server.state, s.server.rate, reading),
                    1.0 - reading.unwrap_or(0.0),
                    s.server.running(),
                )
            };
            tray.update(&tooltip, color, pose, uneaten, running);

            match tray.poll() {
                Some(tray::Action::Open) => {
                    // nothing closes the sheet by itself any more, so the icon is a switch
                    let open = st.borrow().window;
                    match open {
                        Some(w) => {
                            w.update(cx, |_, window, _| window.remove_window()).ok();
                            st.borrow_mut().window = None;
                        }
                        None => {
                            let st2 = st.clone();
                            cx.update(|cx| open_flyout(cx, st2)).ok();
                        }
                    }
                }
                Some(tray::Action::Start) => st.borrow_mut().start(),
                Some(tray::Action::Stop) => st.borrow_mut().server.stop(),
                Some(tray::Action::Quit) => {
                    st.borrow_mut().server.stop();
                    cx.update(|cx| cx.quit()).ok();
                    return;
                }
                None => {}
            }

            let window = st.borrow().window;
            if let Some(w) = window {
                // The sheet stays until it is put away by hand: losing focus is not a
                // reason to take a page out from under someone.
                if w.update(cx, |_, _, cx| cx.notify()).is_err() {
                    st.borrow_mut().window = None;
                }
            }
        })
        .detach();
    });
}
