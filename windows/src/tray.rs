//! The tray icon is the tool. It carries the state in the llama's pose and its colour,
//! the model and rate in its tooltip, and the few actions worth having without opening
//! anything; the flyout is for the rest, and the preset file for everything else.
//!
//! Sixteen pixels hold a mark or two digits, not both, so the mark won: the rate is in
//! the tooltip, and the prompt being read is the dots the llama eats.

use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

use crate::llama::{self, Pose};
use crate::server::State;

const SIZE: usize = 16;

pub enum Action {
    Open,
    Start,
    Stop,
    Quit,
}

pub fn color_for(state: &State) -> (u8, u8, u8) {
    match state {
        State::Ready => (60, 180, 90),
        State::Loading => (70, 130, 220),
        State::Calibrating | State::Adopted(_) | State::Busy => (224, 157, 83),
        State::Failed(_) => (210, 70, 70),
        State::Stopped => (130, 136, 143),
    }
}

/// What the animal is doing, from what the server is doing.
pub fn pose_for(state: &State, rate: f32, reading: Option<f32>) -> Pose {
    match state {
        State::Failed(_) => Pose::Sitting,
        State::Loading | State::Calibrating => Pose::Rising,
        State::Ready if reading.is_some() => Pose::Grazing,
        State::Ready if rate > 0.0 => Pose::Galloping,
        State::Ready | State::Adopted(_) => Pose::Standing,
        State::Busy => Pose::Lying,
        State::Stopped => Pose::Lying,
    }
}

pub struct Tray {
    _icon: Option<TrayIcon>,
    start: MenuItem,
    stop: MenuItem,
    open: MenuItem,
    login: CheckMenuItem,
    quit: MenuItem,
    last_tooltip: String,
    last_mark: (Pose, u8, (u8, u8, u8)),
}

impl Tray {
    pub fn new() -> Self {
        let open = MenuItem::new("Open panel", true, None);
        let start = MenuItem::new("Start", true, None);
        let stop = MenuItem::new("Stop", false, None);
        let login =
            CheckMenuItem::new("Start on login", true, crate::settings::start_on_login(), None);
        let quit = MenuItem::new("Quit", true, None);
        let menu = Menu::new();
        for item in [
            &open as &dyn tray_icon::menu::IsMenuItem,
            &PredefinedMenuItem::separator(),
            &start,
            &stop,
            &PredefinedMenuItem::separator(),
            &login,
            &quit,
        ] {
            menu.append(item).ok();
        }
        let icon_result = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            // Left is the flyout and right is the menu. Without this the menu opens on
            // both, so a left click flashed it before the sheet appeared.
            .with_menu_on_left_click(false)
            .with_tooltip("Local AI Server")
            .with_icon(mark(Pose::Lying, 1.0, (130, 136, 143)))
            .build();
        let icon = match icon_result {
            Ok(i) => Some(i),
            Err(e) => {
                // Without this the app runs with no icon and no menu, silently.
                eprintln!("local-ai-server: tray icon could not be created: {e}");
                None
            }
        };
        Tray {
            _icon: icon,
            start,
            stop,
            open,
            login,
            quit,
            last_tooltip: String::new(),
            last_mark: (Pose::Lying, 255, (130, 136, 143)),
        }
    }

    /// `uneaten` is how much of the prompt is still to read, 0..1.
    pub fn update(
        &mut self,
        tooltip: &str,
        color: (u8, u8, u8),
        pose: Pose,
        uneaten: f32,
        running: bool,
    ) {
        if tooltip != self.last_tooltip {
            self.last_tooltip = tooltip.to_string();
            if let Some(i) = self._icon.as_ref() {
                i.set_tooltip(Some(tooltip)).ok();
            }
        }
        // Redraw only when the picture would differ: the dots go in thirds, so the meal
        // is compared at the step it is drawn in rather than at every percent.
        let step = (uneaten.clamp(0.0, 1.0) * 3.0 - 0.001).ceil().max(0.0) as u8;
        let mark_now = (pose, step, color);
        if mark_now != self.last_mark {
            self.last_mark = mark_now;
            if let Some(i) = self._icon.as_ref() {
                i.set_icon(Some(mark(pose, uneaten, color))).ok();
            }
        }
        self.start.set_enabled(!running);
        self.stop.set_enabled(running);
    }

    pub fn poll(&self) -> Option<Action> {
        // A left click on the icon opens the flyout; the menu is the right button.
        while let Ok(ev) = TrayIconEvent::receiver().try_recv() {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = ev
            {
                return Some(Action::Open);
            }
        }
        while let Ok(ev) = MenuEvent::receiver().try_recv() {
            let id = ev.id();
            if id == self.open.id() {
                return Some(Action::Open);
            } else if id == self.start.id() {
                return Some(Action::Start);
            } else if id == self.stop.id() {
                return Some(Action::Stop);
            } else if id == self.login.id() {
                // the checkbox has already flipped itself; make the registry agree
                crate::settings::set_start_on_login(self.login.is_checked()).ok();
                self.login.set_checked(crate::settings::start_on_login());
                return None;
            } else if id == self.quit.id() {
                return Some(Action::Quit);
            }
        }
        None
    }
}

fn mark(pose: Pose, uneaten: f32, color: (u8, u8, u8)) -> Icon {
    Icon::from_rgba(llama::rgba(pose, uneaten, color, SIZE), SIZE as u32, SIZE as u32)
        .expect("16x16 rgba is a valid icon")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_state_has_its_own_colour() {
        let states = [
            State::Ready,
            State::Loading,
            State::Calibrating,
            State::Failed(String::new()),
            State::Stopped,
        ];
        let colors: Vec<_> = states.iter().map(color_for).collect();
        for (i, c) in colors.iter().enumerate() {
            assert!(
                !colors[i + 1..].contains(c),
                "two states share a colour, so the icon cannot tell them apart"
            );
        }
    }

    #[test]
    fn the_pose_says_what_the_server_is_doing() {
        assert_eq!(pose_for(&State::Stopped, 0.0, None), Pose::Lying);
        assert_eq!(pose_for(&State::Loading, 0.0, None), Pose::Rising);
        assert_eq!(pose_for(&State::Ready, 0.0, None), Pose::Standing);
        assert_eq!(pose_for(&State::Ready, 27.0, None), Pose::Galloping);
        // reading the prompt wins over the rate left over from the last reply
        assert_eq!(pose_for(&State::Ready, 27.0, Some(0.4)), Pose::Grazing);
        assert_eq!(pose_for(&State::Failed("x".into()), 0.0, None), Pose::Sitting);
    }
}
