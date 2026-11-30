//! Local AI Server, Windows panel. Same job as the Omarchy bar widget: start, stop and
//! tune a local inference server without a terminal. The engine here is RustingStrata,
//! whose settings live in strata-<name>.toml presets that `rustingstrata --preset` and
//! `calibrate --preset` read and write, so the panel and the command line stay the same.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod theme;

use gpui::{
    div, prelude::*, px, rgb, size, App, Application, Bounds, Context, SharedString, Window,
    WindowBounds, WindowOptions,
};
use theme::Theme;

const FONT: &str = "JetBrainsMono NF";
const PRESET_DIR: &str = r"C:\Users\young\models";

// The plugin's icon set: Nerd Font nf-fa-*, the same codepoints Panel.qml uses.
mod icon {
    pub const CHECK: &str = "\u{f00c}";
    pub const REMOVE: &str = "\u{f00d}";
    pub const REFRESH: &str = "\u{f021}";
    pub const CHEVRON: &str = "\u{f078}";
    pub const PLUS: &str = "\u{f067}";
    pub const MINUS: &str = "\u{f068}";
    pub const WARNING: &str = "\u{f071}";
}

#[derive(PartialEq, Clone, Copy)]
enum Tab {
    Server,
    Model,
    Tuning,
}

struct Panel {
    theme: Theme,
    tab: Tab,
    model: String,
    models: Vec<String>,
    rows: Vec<(SharedString, SharedString)>,
}

impl Panel {
    fn new() -> Self {
        let models = presets();
        let model = models.first().cloned().unwrap_or_else(|| "none".into());
        let rows = tuning_rows(&model);
        Panel {
            theme: Theme::system(None, None),
            tab: Tab::Server,
            model,
            models,
            rows,
        }
    }

    fn tab_button(&self, tab: Tab, label: &'static str, cx: &mut Context<Self>) -> impl IntoElement {
        let active = self.tab == tab;
        let t = self.theme;
        div()
            .id(label)
            .px_3()
            .pb_1()
            .border_b_2()
            .border_color(if active { rgb(t.accent) } else { rgb(0x00000000) })
            .text_color(if active { rgb(t.accent) } else { rgb(t.muted) })
            .child(label)
            .on_click(cx.listener(move |this, _, _, cx| {
                this.tab = tab;
                cx.notify();
            }))
    }

    /// label · · · · · · value, the panel's signature row.
    fn row(&self, label: impl Into<SharedString>, value: impl Into<SharedString>) -> impl IntoElement {
        let t = self.theme;
        div()
            .flex()
            .items_end()
            .gap_2()
            .py(px(3.0))
            .child(div().text_color(rgb(t.text)).child(label.into()))
            .child(
                div()
                    .flex_1()
                    .h(px(9.0))
                    .border_b_1()
                    .border_dashed()
                    .border_color(rgb(t.border)),
            )
            .child(div().text_color(rgb(t.muted)).child(value.into()))
    }
}

impl Render for Panel {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.theme;
        let body = match self.tab {
            Tab::Server => div()
                .flex()
                .flex_col()
                .child(self.row("Engine", "RustingStrata"))
                .child(self.row("host:port", "127.0.0.1:8080"))
                .child(self.row("Build", "1.4.4"))
                .child(self.row("Start on login", "off")),
            Tab::Model => {
                let mut list = div().flex().flex_col().gap_1();
                for m in self.models.clone() {
                    let current = m == self.model;
                    list = list.child(
                        div()
                            .flex()
                            .gap_2()
                            .text_color(if current { rgb(t.accent) } else { rgb(t.text) })
                            .child(if current { icon::CHECK } else { " " })
                            .child(m),
                    );
                }
                div().flex().flex_col().child(self.row("Preset dir", PRESET_DIR)).child(list)
            }
            Tab::Tuning => {
                let mut list = div().flex().flex_col();
                for (k, v) in self.rows.clone() {
                    list = list.child(self.row(k, v));
                }
                list
            }
        };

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
            // header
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
                                    .child(div().size(px(8.0)).rounded_full().bg(rgb(t.muted)))
                                    .child("Stopped · RustingStrata"),
                            )
                            .child(div().text_color(rgb(t.muted)).child("127.0.0.1:8080")),
                    )
                    .child(div().id("start").text_color(rgb(t.accent)).child("Start")),
            )
            .child(div().h(px(1.0)).bg(rgb(t.border)))
            // tabs
            .child(
                div()
                    .flex()
                    .gap_4()
                    .child(self.tab_button(Tab::Server, "Server", cx))
                    .child(self.tab_button(Tab::Model, "Model", cx))
                    .child(self.tab_button(Tab::Tuning, "Tuning", cx)),
            )
            .child(div().flex_1().child(body))
            // footer
            .child(
                div()
                    .flex()
                    .justify_between()
                    .text_color(rgb(t.muted))
                    .child(div().id("log").child("Show log"))
                    .child(div().id("settings").child(format!("Settings {}", icon::CHEVRON))),
            )
    }
}

fn presets() -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(PRESET_DIR)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            n.strip_prefix("strata-")
                .and_then(|n| n.strip_suffix(".toml"))
                .map(str::to_string)
        })
        .collect();
    v.sort();
    v
}

/// Every `key = value` of the preset, in file order: the tuning tab is the file.
fn tuning_rows(model: &str) -> Vec<(SharedString, SharedString)> {
    let path = format!(r"{PRESET_DIR}\strata-{model}.toml");
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter(|l| !l.trim_start().starts_with('#'))
        .filter_map(|l| {
            let (k, v) = l.split_once('=')?;
            let v = v.trim().trim_matches('"');
            // the model path is long and belongs to the Model tab
            (k.trim() != "model").then(|| (k.trim().to_string().into(), v.to_string().into()))
        })
        .collect()
}

fn main() {
    Application::new().run(|cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(520.0), px(560.0)), cx);
        cx.open_window(
            WindowOptions {
                focus: true,
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: None,
                ..Default::default()
            },
            |_, cx| cx.new(|_| Panel::new()),
        )
        .unwrap();
        cx.activate(true);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tuning_rows_skip_comments_and_the_model_path() {
        // the real preset is the fixture: if it moves, this test says so
        let rows = tuning_rows(&presets()[0]);
        assert!(rows.iter().any(|(k, _)| k.as_ref() == "ctx"));
        assert!(rows.iter().all(|(k, _)| k.as_ref() != "model"));
        assert!(rows.iter().all(|(k, _)| !k.starts_with('#')));
    }
}
