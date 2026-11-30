//! What the gauges read. Windows has no /proc and no `cgroup`: graphics memory comes from
//! nvidia-smi, and the processor share from GetProcessTimes on the server's own process.
//! Both are polled on a thread, because nvidia-smi takes tens of milliseconds and the
//! panel repaints four times a second.

use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

#[derive(Default, Clone, Copy)]
pub struct Stats {
    pub vram_mb: u64,
    pub vram_total_mb: u64,
    /// 0.0 to 1.0 of one machine's worth of processor, not of one core.
    pub cpu: f32,
}

#[derive(Default)]
struct Shared {
    vram: AtomicU64,
    vram_total: AtomicU64,
    cpu_milli: AtomicU32,
    pid: AtomicU32,
}

pub struct Probe {
    shared: Arc<Shared>,
}

impl Probe {
    pub fn new() -> Self {
        let shared = Arc::new(Shared::default());
        let s = shared.clone();
        thread::spawn(move || {
            let mut last: Option<(Instant, u64)> = None;
            let cores = thread::available_parallelism().map(|n| n.get()).unwrap_or(8) as f64;
            loop {
                if let Some((used, total)) = nvidia_memory() {
                    s.vram.store(used, Ordering::Relaxed);
                    s.vram_total.store(total, Ordering::Relaxed);
                }
                let pid = s.pid.load(Ordering::Relaxed);
                if pid == 0 {
                    last = None;
                    s.cpu_milli.store(0, Ordering::Relaxed);
                } else if let Some(busy) = process_cpu_100ns(pid) {
                    let now = Instant::now();
                    if let Some((t0, b0)) = last {
                        let wall = now.duration_since(t0).as_secs_f64();
                        // FILETIME counts 100 ns ticks of processor time across all cores
                        let used = (busy.saturating_sub(b0)) as f64 / 1e7;
                        if wall > 0.0 {
                            let share = (used / wall / cores).clamp(0.0, 1.0);
                            s.cpu_milli.store((share * 1000.0) as u32, Ordering::Relaxed);
                        }
                    }
                    last = Some((now, busy));
                } else {
                    last = None;
                }
                thread::sleep(Duration::from_millis(1500));
            }
        });
        Probe { shared }
    }

    /// Which process to watch, or 0 for none.
    pub fn watch(&self, pid: u32) {
        if self.shared.pid.swap(pid, Ordering::Relaxed) != pid {
            self.shared.cpu_milli.store(0, Ordering::Relaxed);
        }
    }

    pub fn get(&self) -> Stats {
        Stats {
            vram_mb: self.shared.vram.load(Ordering::Relaxed),
            vram_total_mb: self.shared.vram_total.load(Ordering::Relaxed),
            cpu: self.shared.cpu_milli.load(Ordering::Relaxed) as f32 / 1000.0,
        }
    }
}

fn nvidia_memory() -> Option<(u64, u64)> {
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("nvidia-smi")
        .args([
            "--query-gpu=memory.used,memory.total",
            "--format=csv,noheader,nounits",
        ])
        .creation_flags(0x0800_0000)
        .output()
        .ok()?;
    parse_nvidia(&String::from_utf8_lossy(&out.stdout))
}

fn parse_nvidia(text: &str) -> Option<(u64, u64)> {
    let line = text.lines().next()?;
    let (used, total) = line.split_once(',')?;
    Some((used.trim().parse().ok()?, total.trim().parse().ok()?))
}

/// Kernel plus user time of a process, in 100 ns ticks.
fn process_cpu_100ns(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let ok = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        let as_u64 = |f: FILETIME| ((f.dwHighDateTime as u64) << 32) | f.dwLowDateTime as u64;
        Some(as_u64(kernel) + as_u64(user))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_two_numbers_nvidia_smi_prints() {
        assert_eq!(parse_nvidia("2370, 8151\n"), Some((2370, 8151)));
        assert_eq!(parse_nvidia(""), None);
        // a driver error prints words, not numbers
        assert_eq!(parse_nvidia("NVIDIA-SMI has failed\n"), None);
    }

    #[test]
    fn processor_time_goes_up_while_the_process_works() {
        let me = std::process::id();
        let before = process_cpu_100ns(me).expect("own process times are readable");
        // process times move in scheduler quanta, so a short test can read the same
        // value twice: burn enough to cross one.
        let spin = Instant::now();
        let mut n: u64 = 0;
        while spin.elapsed() < Duration::from_millis(120) {
            n = n.wrapping_add(spin.elapsed().subsec_nanos() as u64);
        }
        assert!(n > 0);
        let after = process_cpu_100ns(me).expect("own process times are readable");
        assert!(after > before, "{before} -> {after}: the counter did not move");
        // a pid that cannot exist is reported as missing, not as zero work
        assert_eq!(process_cpu_100ns(0xffff_fff0), None);
    }
}
