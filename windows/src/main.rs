//! Local AI Server, Windows. A tool in the tray, not an application you go and open: the
//! icon carries the state and the rate, and a left click drops a small sheet above the
//! notification area with the few things worth changing without a terminal. Anything
//! past that is the preset file, which is also what the command line reads.
//!
//! The sheet is drawn the way the Omarchy panel draws: paper with a hard offset shadow,
//! an index tab naming the engine, ruled rows, and keys that sink into their shadow.
//! The colours are the system's - there the shell theme, here the Windows accent.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod preset;
mod server;
mod settings;
mod stats;
mod theme;
mod tray;

use std::cell::RefCell;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui::{
    div, point, prelude::*, px, rgb, size, App, Application, Bounds, Context, SharedString, Timer,
    Window, WindowBounds, WindowHandle, WindowOptions,
};
use server::{Server, State};
use settings::Settings;
use theme::Theme;

const FONT: &str = "JetBrainsMono NF";
const FLYOUT: (f32, f32) = (360.0, 330.0);

/// The plugin's icon set, same nf-fa-* codepoints as Panel.qml.
mod icon {
    pub const REFRESH: &str = "\u{f021}";
    pub const WARNING: &str = "\u{f071}";
}

const CTX_CHOICES: [u32; 4] = [8192, 32768, 65536, 100000];
const KV_CHOICES: [&str; 4] = ["f16", "q8", "q4", "q2"];

pub struct AppState {
    pub server: Server,
    pub probe: stats::Probe,
    pub window: Option<WindowHandle<Sheet>>,
    pub opened_at: Option<Instant>,
    pub settings: Settings,
    pub model: String,
}

impl AppState {
    fn preset(&self) -> std::path::PathBuf {
        preset::path(&self.model)
    }
    fn start(&mut self) {
        let (p, port) = (self.preset(), self.settings.port);
        self.server.serve(&p, port);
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
    models: Vec<String>,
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
            models: preset::list(),
        }
    }

    fn tone(theme: &Theme, state: &State) -> u32 {
        match state {
            State::Ready => theme.accent,
            State::Loading => theme.accent,
            State::Calibrating | State::Adopted => theme.warn,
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
            State::Adopted => "adopted".into(),
            State::Failed(_) => "failed".into(),
            State::Stopped => "stopped".into(),
        }
    }

    /// A fact: a rule, then label left and detail right. The rule is the row's, as on
    /// ruled paper, not a line of dots between the two.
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
                    .child(div().opacity(0.55).child(label.into()))
                    .child(div().opacity(0.9).child(detail.into())),
            )
    }

    /// A fact whose value has a fixed set: one click commits the next, nothing to type.
    fn choice(
        &self,
        id: &'static str,
        label: &'static str,
        value: String,
        cx: &mut Context<Self>,
        on_click: impl Fn(&mut Sheet, &mut Context<Sheet>) + 'static,
    ) -> impl IntoElement {
        let t = self.theme;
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
                    .on_click(cx.listener(move |this, _, _, cx| {
                        on_click(this, cx);
                        cx.notify();
                    }))
                    .child(div().opacity(0.85).child(label))
                    .child(div().text_color(rgb(t.accent)).child(value)),
            )
    }

    /// Four bars lit from the bottom up as the card takes more of the model, then one
    /// small bar a measure. Same shapes as ServerGauges in the QML.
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
                .child(
                    div()
                        .w(px(34.0))
                        .text_size(px(9.0))
                        .opacity(0.55)
                        .text_right()
                        .child(label),
                )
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
            .py(px(3.0))
            .child(stack)
            .child(
                div()
                    .text_size(px(11.0))
                    .opacity(0.7)
                    .child(match share {
                        Some(s) => format!("GPU {}%", (s * 100.0).round()),
                        None => "GPU ?".to_string(),
                    }),
            )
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
        let face = div()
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
            .child(label.into());

        div()
            .id(id)
            .relative()
            .opacity(if able { 1.0 } else { 0.4 })
            // the shadow is a hard offset block, not a blur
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
            .child(div().relative().child(face))
            .when(able, |d| {
                d.on_click(cx.listener(move |this, _, _, cx| {
                    on_click(this, cx);
                    cx.notify();
                }))
            })
    }
}

impl Render for Sheet {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        let (state, rate, prefill, running, model, port) = {
            let s = self.state.borrow();
            (
                s.server.state.clone(),
                s.server.rate,
                s.server.prefill,
                s.server.running(),
                s.model.clone(),
                s.settings.port,
            )
        };
        let tone = Sheet::tone(&t, &state);
        let ctx: u32 = preset::get(&model, "ctx").and_then(|v| v.parse().ok()).unwrap_or(4096);
        let kv = preset::get(&model, "kv").unwrap_or_else(|| "f16".into());
        let file = preset::model_file(&model)
            .map(|(p, s)| format!("{} · {}", preset::tail(&preset::file_name(&p), 28), preset::human_size(s)))
            .unwrap_or_else(|| "file missing".into());
        let (m1, m2, kv_now) = (model.clone(), model.clone(), kv.clone());

        // the sheet: shadow block, then the body, with the engine on a tab above it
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
                    // the index tab, sitting above the sheet
                    .child(
                        div()
                            .absolute()
                            .left(px(12.0))
                            .top(px(-14.0))
                            .px(px(8.0))
                            .py(px(1.0))
                            .rounded(px(3.0))
                            .bg(rgb(tone))
                            .text_size(px(11.0))
                            .font_weight(gpui::FontWeight::BOLD)
                            .text_color(rgb(t.bg))
                            .child("RustingStrata"),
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
                            // title line: the model, and what it is doing
                            .child(
                                div()
                                    .flex()
                                    .justify_between()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        div()
                                            .font_weight(gpui::FontWeight::BOLD)
                                            .opacity(if running { 1.0 } else { 0.6 })
                                            .child(model.clone()),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .text_color(if running { rgb(tone) } else { rgb(t.text) })
                                            .opacity(if running { 0.95 } else { 0.5 })
                                            .child(Sheet::status_text(&state, rate)),
                                    ),
                            )
                            .when(!server::installed(), |d| {
                                d.child(
                                    div()
                                        .text_color(rgb(t.warn))
                                        .text_size(px(12.0))
                                        .child(format!("{} rustingstrata.exe not found", icon::WARNING)),
                                )
                            })
                            .child(self.fact("endpoint", format!("127.0.0.1:{port}")))
                            .child(self.fact("file", file))
                            .child(self.choice("ctx", "context", ctx.to_string(), cx, move |this, _| {
                                let i = CTX_CHOICES.iter().position(|c| *c == ctx).unwrap_or(0);
                                preset::set(&m1, "ctx", &CTX_CHOICES[(i + 1) % CTX_CHOICES.len()].to_string());
                                this.state.borrow_mut().restart_if_running();
                            }))
                            .child(self.choice("kv", "kv cache", kv, cx, move |this, _| {
                                let i = KV_CHOICES.iter().position(|k| *k == kv_now).unwrap_or(0);
                                preset::set(&m2, "kv", &format!("\"{}\"", KV_CHOICES[(i + 1) % KV_CHOICES.len()]));
                                this.state.borrow_mut().restart_if_running();
                            }))
                            .when(running, |d| d.child(self.gauges()))
                            .child(self.fact(
                                "prefill",
                                if prefill > 0.0 { format!("{prefill:.0} tok/s") } else { "-".into() },
                            ))
                            // another model, when there is one to pick
                            .when(self.models.len() > 1, |d| {
                                let mut tabs = div().flex().flex_wrap().gap(px(4.0)).pt(px(6.0));
                                for (i, m) in self.models.clone().into_iter().enumerate() {
                                    let current = m == model;
                                    let name = m.clone();
                                    tabs = tabs.child(
                                        div()
                                            .id(("m", i))
                                            .px(px(6.0))
                                            .py(px(2.0))
                                            .rounded(px(3.0))
                                            .text_size(px(11.0))
                                            .font_weight(gpui::FontWeight::BOLD)
                                            .when(current, |d| d.bg(rgb(t.accent)).text_color(rgb(t.bg)))
                                            .when(!current, |d| {
                                                d.bg(rgb(t.key_face(false))).opacity(0.75)
                                            })
                                            .child(m)
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                let mut s = this.state.borrow_mut();
                                                s.model = name.clone();
                                                s.restart_if_running();
                                                drop(s);
                                                cx.notify();
                                            })),
                                    );
                                }
                                d.child(tabs)
                            })
                            .child(div().flex_1())
                            // the keys
                            .child(
                                div()
                                    .flex()
                                    .gap(px(8.0))
                                    .pt(px(4.0))
                                    .child(self.key(
                                        "startstop",
                                        if running { "Stop" } else { "Start" },
                                        !running,
                                        running || (server::installed() && !model.is_empty()),
                                        cx,
                                        |this, _| {
                                            let mut s = this.state.borrow_mut();
                                            if s.server.running() {
                                                s.server.stop();
                                            } else {
                                                s.start();
                                            }
                                        },
                                    ))
                                    .child(self.key(
                                        "calibrate",
                                        format!("{} Calibrate", icon::REFRESH),
                                        false,
                                        !running && server::installed(),
                                        cx,
                                        |this, _| {
                                            let mut s = this.state.borrow_mut();
                                            let p = s.preset();
                                            s.server.calibrate(&p);
                                        },
                                    ))
                                    .child(self.key("chat", "Chat", false, running, cx, move |this, _| {
                                        let port = this.state.borrow().settings.port;
                                        open_url(&format!("http://127.0.0.1:{port}/"));
                                    })),
                            )
                            .child(
                                div()
                                    .flex()
                                    .justify_between()
                                    .pt(px(6.0))
                                    .text_size(px(11.0))
                                    .opacity(0.55)
                                    .child(
                                        div()
                                            .id("preset")
                                            .child("Edit preset")
                                            .on_click(cx.listener(|this, _, _, _| {
                                                let p = this.state.borrow().preset();
                                                std::process::Command::new("notepad.exe").arg(p).spawn().ok();
                                            })),
                                    )
                                    .child(div().id("settings").child("Settings").on_click(
                                        cx.listener(|this, _, _, _| {
                                            this.state.borrow().settings.save();
                                            std::process::Command::new("notepad.exe")
                                                .arg(settings::config_path())
                                                .spawn()
                                                .ok();
                                        }),
                                    )),
                            ),
                    ),
            )
    }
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
        move |_, cx| cx.new(|_| Sheet::new(st)),
    ) {
        let mut s = state.borrow_mut();
        s.window = Some(handle);
        s.opened_at = Some(Instant::now());
    }
}

fn main() {
    Application::new().run(|cx: &mut App| {
        let settings = Settings::load();
        let models = preset::list();
        let state = Rc::new(RefCell::new(AppState {
            server: Server::new(settings.port),
            probe: stats::Probe::new(),
            window: None,
            opened_at: None,
            model: models.first().cloned().unwrap_or_default(),
            settings,
        }));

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

            let (tooltip, color, running) = {
                let mut s = st.borrow_mut();
                s.server.tick();
                let pid = s.server.pid().unwrap_or(0);
                s.probe.watch(pid);
                let text = format!(
                    "{} · {}",
                    s.model,
                    Sheet::status_text(&s.server.state, s.server.rate)
                );
                (text, tray::color_for(&s.server.state), s.server.running())
            };
            tray.update(&tooltip, color, running);

            match tray.poll() {
                Some(tray::Action::Open) => {
                    let st2 = st.clone();
                    cx.update(|cx| open_flyout(cx, st2)).ok();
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

            let (window, opened_at) = {
                let s = st.borrow();
                (s.window, s.opened_at)
            };
            if let Some(w) = window {
                // A flyout goes away when you look elsewhere, like the tray flyouts
                // Windows itself puts there. The grace keeps the opening click from
                // closing it before it has been drawn.
                let settled = opened_at.is_none_or(|t| t.elapsed() > Duration::from_millis(600));
                let keep = w
                    .update(cx, |_, window, cx| {
                        cx.notify();
                        window.is_window_active()
                    })
                    .unwrap_or(false);
                if !keep && settled {
                    w.update(cx, |_, window, _| window.remove_window()).ok();
                    let mut s = st.borrow_mut();
                    s.window = None;
                    s.opened_at = None;
                }
            }
        })
        .detach();
    });
}
