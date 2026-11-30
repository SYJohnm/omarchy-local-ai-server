//! Local AI Server, Windows panel. Same job as the Omarchy bar widget: run and tune a
//! local inference server without a terminal, and without a console window ever showing.
//! The engine is RustingStrata; its settings are the strata-<name>.toml presets that
//! `rustingstrata --preset` and `calibrate --preset` already read and write.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod preset;
mod server;
mod settings;
mod theme;

use std::time::Duration;

use gpui::{
    div, prelude::*, px, rgb, size, App, Application, Bounds, Context, SharedString, Timer,
    TitlebarOptions, Window, WindowBounds, WindowOptions,
};
use server::{Server, State};
use settings::Settings;
use theme::Theme;

const FONT: &str = "JetBrainsMono NF";

/// The plugin's icon set, same nf-fa-* codepoints as Panel.qml.
mod icon {
    pub const CHECK: &str = "\u{f00c}";
    pub const REFRESH: &str = "\u{f021}";
    pub const CHEVRON: &str = "\u{f078}";
    pub const WARNING: &str = "\u{f071}";
}

const CTX_CHOICES: [u32; 4] = [8192, 32768, 65536, 100000];
const KV_CHOICES: [&str; 4] = ["f16", "q8", "q4", "q2"];

#[derive(PartialEq, Clone, Copy)]
enum Tab {
    Server,
    Model,
    Tuning,
}

struct Panel {
    theme: Theme,
    settings: Settings,
    tab: Tab,
    model: String,
    models: Vec<String>,
    server: Server,
    show_log: bool,
}

impl Panel {
    fn new() -> Self {
        let settings = Settings::load();
        let models = preset::list();
        let model = models.first().cloned().unwrap_or_default();
        let server = Server::new(settings.port);
        Panel {
            theme: Theme::system(settings.accent, settings.dark),
            tab: Tab::Server,
            model,
            models,
            server,
            show_log: false,
            settings,
        }
    }

    fn status_color(&self) -> u32 {
        match self.server.state {
            State::Ready => self.theme.ok,
            State::Loading => self.theme.accent,
            State::Calibrating => self.theme.warn,
            State::Adopted => self.theme.warn,
            State::Failed(_) => 0xd2_4646,
            State::Stopped => self.theme.muted,
        }
    }

    fn status_text(&self) -> String {
        match &self.server.state {
            State::Ready if self.server.rate > 0.0 => {
                format!("Running · {:.1} tok/s", self.server.rate)
            }
            State::Ready => "Running".into(),
            State::Loading => "Loading".into(),
            State::Calibrating => "Calibrating".into(),
            State::Adopted => "Adopted".into(),
            State::Failed(_) => "Failed".into(),
            State::Stopped => "Stopped".into(),
        }
    }

    fn tick(&mut self) {
        self.server.tick();
    }

    // --- small building blocks, shaped like the plugin's panel -------------

    fn text_button(
        &self,
        id: &'static str,
        label: impl Into<SharedString>,
        enabled: bool,
        cx: &mut Context<Self>,
        on_click: impl Fn(&mut Panel, &mut Context<Panel>) + 'static,
    ) -> impl IntoElement {
        let t = self.theme;
        div()
            .id(id)
            .px_2()
            .py(px(2.0))
            .rounded_sm()
            .text_color(if enabled { rgb(t.accent) } else { rgb(t.muted) })
            .child(label.into())
            .when(enabled, |d| {
                d.hover(|s| s.bg(rgb(t.panel)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        on_click(this, cx);
                        cx.notify();
                    }))
            })
    }

    /// label · · · · · value
    fn row(
        &self,
        label: impl Into<SharedString>,
        value: impl Into<SharedString>,
    ) -> impl IntoElement {
        let t = self.theme;
        div()
            .flex()
            .items_end()
            .gap_2()
            .py(px(3.0))
            .child(div().flex_none().text_color(rgb(t.text)).child(label.into()))
            .child(
                div()
                    .flex_1()
                    .h(px(10.0))
                    .border_b_1()
                    .border_dashed()
                    .border_color(rgb(t.border)),
            )
            .child(div().flex_none().text_color(rgb(t.muted)).child(value.into()))
    }

    /// The same row, but the value cycles through a list when clicked - the plugin's
    /// "click to cycle" idiom, which saves writing a text field for four choices.
    fn cycle_row(
        &self,
        id: &'static str,
        label: &'static str,
        value: String,
        cx: &mut Context<Self>,
        on_click: impl Fn(&mut Panel, &mut Context<Panel>) + 'static,
    ) -> impl IntoElement {
        let t = self.theme;
        div()
            .id(id)
            .flex()
            .items_end()
            .gap_2()
            .py(px(3.0))
            .hover(|s| s.bg(rgb(t.panel)))
            .on_click(cx.listener(move |this, _, _, cx| {
                on_click(this, cx);
                cx.notify();
            }))
            .child(div().flex_none().text_color(rgb(t.text)).child(label))
            .child(
                div()
                    .flex_1()
                    .h(px(10.0))
                    .border_b_1()
                    .border_dashed()
                    .border_color(rgb(t.border)),
            )
            .child(div().flex_none().text_color(rgb(t.accent)).child(value))
    }

    // --- tabs --------------------------------------------------------------

    fn server_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        let login_on = settings::start_on_login();
        let mut col = div().flex().flex_col();

        if !server::installed() {
            col = col.child(
                div()
                    .text_color(rgb(t.warn))
                    .py_2()
                    .child(format!("{} rustingstrata.exe not found", icon::WARNING)),
            );
        }
        col.child(self.row("Engine", "RustingStrata"))
            .child(self.row("host:port", format!("127.0.0.1:{}", self.settings.port)))
            .child(self.row("Preset dir", self.settings.preset_dir.display().to_string()))
            .child(self.cycle_row(
                "login",
                "Start on login",
                if login_on { "on".into() } else { "off".into() },
                cx,
                move |_, _| {
                    settings::set_start_on_login(!login_on).ok();
                },
            ))
            .child(self.row(
                "Last prefill",
                if self.server.prefill > 0.0 {
                    format!("{:.0} tok/s", self.server.prefill)
                } else {
                    "-".into()
                },
            ))
            .when(matches!(self.server.state, State::Adopted), |d| {
                d.child(
                    div().pt_2().text_color(rgb(t.muted)).child(
                        "Something already listens on this port. It was not started here, so it is left alone.",
                    ),
                )
            })
    }

    fn model_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        let mut list = div().flex().flex_col().gap(px(2.0));
        for (i, m) in self.models.iter().enumerate() {
            let current = *m == self.model;
            let name = m.clone();
            let file = preset::model_file(m)
                .map(|(p, s)| format!("{}  {}", preset::file_name(&p), preset::human_size(s)))
                .unwrap_or_else(|| "file missing".into());
            list = list.child(
                div()
                    .id(("model", i))
                    .flex()
                    .flex_col()
                    .px_2()
                    .py_1()
                    .rounded_sm()
                    .when(current, |d| d.bg(rgb(t.panel)))
                    .hover(|s| s.bg(rgb(t.panel)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.model = name.clone();
                        if this.server.running() {
                            this.server.stop();
                            let p = preset::path(&this.model);
                            this.server.serve(&p, this.settings.port);
                        }
                        cx.notify();
                    }))
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .text_color(if current { rgb(t.accent) } else { rgb(t.text) })
                            .child(if current { icon::CHECK } else { " " })
                            .child(m.clone()),
                    )
                    .child(div().text_color(rgb(t.muted)).text_size(px(11.0)).child(file)),
            );
        }
        div().flex().flex_col().gap_2().child(list)
    }

    fn tuning_tab(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let model = self.model.clone();
        let ctx: u32 = preset::get(&model, "ctx")
            .and_then(|v| v.parse().ok())
            .unwrap_or(4096);
        let kv = preset::get(&model, "kv").unwrap_or_else(|| "f16".into());

        let m1 = model.clone();
        let m2 = model.clone();
        let mut col = div()
            .flex()
            .flex_col()
            .child(self.cycle_row("ctx", "Context", ctx.to_string(), cx, move |this, _| {
                let i = CTX_CHOICES.iter().position(|c| *c == ctx).unwrap_or(0);
                let next = CTX_CHOICES[(i + 1) % CTX_CHOICES.len()];
                preset::set(&m1, "ctx", &next.to_string());
                this.restart_if_running();
            }))
            .child(self.cycle_row("kv", "KV cache", kv.clone(), cx, move |this, _| {
                let i = KV_CHOICES.iter().position(|k| *k == kv).unwrap_or(0);
                let next = KV_CHOICES[(i + 1) % KV_CHOICES.len()];
                preset::set(&m2, "kv", &format!("\"{next}\""));
                this.restart_if_running();
            }));

        // Everything else in the preset, shown as it is. Edit preset opens the file.
        for (k, v) in preset::entries(&model) {
            if k == "ctx" || k == "kv" || k == "model" {
                continue;
            }
            col = col.child(self.row(k, v));
        }
        col
    }

    fn restart_if_running(&mut self) {
        if self.server.running() {
            self.server.stop();
            let p = preset::path(&self.model);
            self.server.serve(&p, self.settings.port);
        }
    }

    fn log_pane(&self) -> impl IntoElement {
        let t = self.theme;
        div()
            .flex()
            .flex_col()
            .max_h(px(180.0))
            .overflow_hidden()
            .p_2()
            .bg(rgb(t.panel))
            .rounded_sm()
            .text_size(px(11.0))
            .text_color(rgb(t.muted))
            .children(
                self.server
                    .log
                    .iter()
                    .rev()
                    .take(12)
                    .rev()
                    .map(|l| div().child(l.clone())),
            )
    }
}

impl Render for Panel {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        let running = self.server.running();
        let can_start = !running && server::installed() && !self.model.is_empty();

        div()
            .flex()
            .flex_col()
            .size_full()
            .bg(rgb(t.bg))
            .font_family(FONT)
            .text_size(px(13.0))
            .text_color(rgb(t.text))
            .p_4()
            .gap_3()
            .child(
                div()
                    .flex()
                    .justify_between()
                    .items_start()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .flex()
                                    .gap_2()
                                    .items_center()
                                    .child(
                                        div()
                                            .size(px(8.0))
                                            .rounded_full()
                                            .bg(rgb(self.status_color())),
                                    )
                                    .child(format!("{} · {}", self.status_text(), self.model)),
                            )
                            .child(
                                div()
                                    .text_color(rgb(t.muted))
                                    .child(format!("127.0.0.1:{}", self.settings.port)),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_1()
                            .child(self.text_button(
                                "startstop",
                                if running { "Stop" } else { "Start" },
                                running || can_start,
                                cx,
                                |this, _| {
                                    if this.server.running() {
                                        this.server.stop();
                                    } else {
                                        let p = preset::path(&this.model);
                                        this.server.serve(&p, this.settings.port);
                                    }
                                },
                            ))
                            .child(self.text_button(
                                "calibrate",
                                format!("{} Calibrate", icon::REFRESH),
                                !running && server::installed(),
                                cx,
                                |this, _| {
                                    let p = preset::path(&this.model);
                                    this.server.calibrate(&p);
                                },
                            )),
                    ),
            )
            .child(div().h(px(1.0)).bg(rgb(t.border)))
            .child(
                div()
                    .flex()
                    .gap_4()
                    .children([Tab::Server, Tab::Model, Tab::Tuning].map(|tab| {
                        let (label, id): (&'static str, &'static str) = match tab {
                            Tab::Server => ("Server", "tab-server"),
                            Tab::Model => ("Model", "tab-model"),
                            Tab::Tuning => ("Tuning", "tab-tuning"),
                        };
                        let active = self.tab == tab;
                        div()
                            .id(id)
                            .px_2()
                            .pb_1()
                            .border_b_2()
                            .border_color(if active { rgb(t.accent) } else { rgb(t.bg) })
                            .text_color(if active { rgb(t.accent) } else { rgb(t.muted) })
                            .hover(|s| s.text_color(rgb(t.text)))
                            .child(label)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.tab = tab;
                                cx.notify();
                            }))
                    })),
            )
            .child(
                div()
                    .flex_1()
                    .overflow_hidden()
                    .child(match self.tab {
                        Tab::Server => self.server_tab(cx).into_any_element(),
                        Tab::Model => self.model_tab(cx).into_any_element(),
                        Tab::Tuning => self.tuning_tab(cx).into_any_element(),
                    }),
            )
            .when(self.show_log, |d| d.child(self.log_pane()))
            .child(
                div()
                    .flex()
                    .justify_between()
                    .text_color(rgb(t.muted))
                    .child(self.text_button(
                        "log",
                        if self.show_log { "Hide log" } else { "Show log" },
                        true,
                        cx,
                        |this, _| this.show_log = !this.show_log,
                    ))
                    .child(self.text_button(
                        "settings",
                        format!("Settings {}", icon::CHEVRON),
                        true,
                        cx,
                        |this, _| {
                            this.settings.save(); // make sure the file exists before opening it
                            std::process::Command::new("notepad.exe")
                                .arg(settings::config_path())
                                .spawn()
                                .ok();
                        },
                    )),
            )
    }
}

fn main() {
    Application::new().run(|cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(540.0), px(580.0)), cx);
        let window = cx
            .open_window(
                WindowOptions {
                    focus: true,
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    window_min_size: Some(size(px(420.0), px(380.0))),
                    app_id: Some("io.github.syjohnm.local-ai-server".into()),
                    titlebar: Some(TitlebarOptions {
                        title: Some("Local AI Server".into()),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                |_, cx| cx.new(|_| Panel::new()),
            )
            .unwrap();

        // One tick drains the server's output and repaints; 250 ms is fast enough to read
        // a rate that changes a few times a second and cheap enough to leave running.
        cx.spawn(async move |cx| loop {
            Timer::after(Duration::from_millis(250)).await;
            if window
                .update(cx, |panel, _, cx| {
                    panel.tick();
                    cx.notify();
                })
                .is_err()
            {
                break;
            }
        })
        .detach();

        cx.activate(true);
    });
}
