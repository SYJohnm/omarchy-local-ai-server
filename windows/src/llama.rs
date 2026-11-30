//! The mark, drawn here as it is drawn in the bar: a small llama in an 18-unit grid,
//! round pencil strokes over a skeleton of points, one pose a state. The skeletons and
//! the stroke widths are LlamaMark.qml's, so the tray icon and the Omarchy bar are the
//! same animal.
//!
//! A tray icon is a bitmap, so the strokes are rasterised here: for each pixel, the
//! distance to the segment, which gives round caps and an antialiased edge for free.
//! No font, no asset, no crate.

#[derive(PartialEq, Clone, Copy, Debug)]
pub enum Pose {
    /// Nothing runs.
    Lying,
    /// A server is starting.
    Rising,
    /// Up and idle.
    Standing,
    /// Reading a prompt: it eats the dots as the prompt goes in.
    Grazing,
    /// Generating.
    Galloping,
    /// It crashed.
    Sitting,
}

/// body (2 points), four legs (hip, knee, foot), tail (2), neck (3), head (2), two ears.
type Skeleton = [f32; 50];

const STANDING: Skeleton = [
    8.0, 10.5, 14.0, 10.5,
    7.2, 12.0, 7.2, 14.5, 7.2, 17.0,
    9.0, 12.0, 9.0, 14.5, 9.0, 17.0,
    12.6, 12.0, 12.6, 14.5, 12.6, 17.0,
    14.4, 12.0, 14.4, 14.5, 14.4, 17.0,
    6.0, 9.5, 4.6, 8.3,
    14.6, 9.5, 15.6, 6.8, 16.6, 4.2,
    16.6, 4.0, 19.2, 4.6,
    16.2, 2.8, 15.8, 0.8,
    17.4, 2.8, 17.8, 0.8,
];

const LYING: Skeleton = [
    8.0, 13.2, 14.0, 13.2,
    7.0, 15.0, 6.5, 16.6, 9.5, 16.6,
    8.5, 15.0, 7.5, 16.6, 9.5, 16.6,
    13.0, 15.0, 12.0, 16.6, 16.0, 16.6,
    14.0, 15.0, 13.0, 16.6, 16.0, 16.6,
    6.0, 12.6, 4.6, 11.6,
    14.5, 12.0, 15.4, 10.2, 16.2, 8.6,
    16.2, 8.4, 18.8, 9.4,
    15.6, 7.6, 14.2, 6.8,
    16.4, 7.4, 15.2, 6.2,
];

const RISING: Skeleton = [
    8.0, 12.4, 14.0, 10.6,
    7.2, 14.0, 9.6, 16.8, 7.4, 16.8,
    8.6, 14.0, 10.4, 16.8, 8.6, 16.8,
    12.6, 12.0, 12.6, 14.5, 12.6, 17.0,
    14.6, 12.0, 14.6, 14.5, 14.6, 17.0,
    6.0, 12.0, 4.6, 11.0,
    14.6, 9.6, 15.6, 7.0, 16.6, 4.6,
    16.6, 4.4, 19.2, 5.0,
    16.2, 3.2, 15.8, 1.2,
    17.4, 3.2, 17.8, 1.2,
];

const GRAZING: Skeleton = [
    8.0, 10.5, 14.0, 10.5,
    7.2, 12.0, 7.2, 14.5, 7.2, 17.0,
    9.0, 12.0, 9.0, 14.5, 9.0, 17.0,
    12.6, 12.0, 12.6, 14.5, 12.6, 17.0,
    14.4, 12.0, 14.4, 14.5, 14.4, 17.0,
    6.0, 9.5, 4.6, 8.3,
    14.4, 9.0, 16.6, 8.4, 19.0, 11.4,
    19.4, 12.6, 21.6, 13.4,
    18.6, 10.6, 17.6, 9.0,
    19.8, 10.8, 20.0, 9.0,
];

const SITTING: Skeleton = [
    8.5, 13.6, 12.0, 10.0,
    8.0, 15.0, 6.5, 16.6, 10.5, 16.6,
    8.6, 15.0, 7.0, 16.6, 10.5, 16.6,
    12.4, 11.5, 12.8, 14.2, 13.2, 17.0,
    13.6, 11.5, 14.3, 14.2, 15.0, 17.0,
    7.0, 14.6, 5.4, 15.6,
    12.6, 8.6, 13.1, 6.4, 13.6, 4.4,
    13.6, 4.2, 16.2, 4.8,
    13.2, 3.0, 12.8, 1.0,
    14.4, 3.0, 14.8, 1.0,
];

fn skeleton(pose: Pose) -> &'static Skeleton {
    match pose {
        // a gallop is the standing skeleton with the legs swung; same bones
        Pose::Standing | Pose::Galloping => &STANDING,
        Pose::Lying => &LYING,
        Pose::Rising => &RISING,
        Pose::Grazing => &GRAZING,
        Pose::Sitting => &SITTING,
    }
}

/// Where the uneaten prompt sits. The Canvas has 26 units of width to put its three
/// dots in; an icon has sixteen pixels, so they come in closer to the muzzle.
const MEAL_X: f32 = 23.0;
const MEAL_STEP: f32 = 1.6;

/// The grid the skeletons live in, widened by the thickest stroke so nothing is clipped.
const MIN_X: f32 = 2.0;
const MAX_X: f32 = 24.5;
const MIN_Y: f32 = 0.0;
const MAX_Y: f32 = 18.5;

/// Round-capped stroke: the distance from the pixel to the segment is the whole of it.
fn stroke(buf: &mut [f32], size: usize, pts: &[f32], width: f32, scale: f32, ox: f32, oy: f32) {
    let half = width * scale / 2.0;
    for seg in pts.windows(4).step_by(2) {
        let (x0, y0) = (seg[0] * scale + ox, seg[1] * scale + oy);
        let (x1, y1) = (seg[2] * scale + ox, seg[3] * scale + oy);
        let (dx, dy) = (x1 - x0, y1 - y0);
        let len2 = dx * dx + dy * dy;
        let lo = |v: f32| (v.floor().max(0.0)) as usize;
        let hi = |v: f32| (v.ceil().min(size as f32 - 1.0)) as usize;
        for py in lo(y0.min(y1) - half - 1.0)..=hi(y0.max(y1) + half + 1.0) {
            for px in lo(x0.min(x1) - half - 1.0)..=hi(x0.max(x1) + half + 1.0) {
                let (cx, cy) = (px as f32 + 0.5, py as f32 + 0.5);
                let t = if len2 > 0.0 {
                    (((cx - x0) * dx + (cy - y0) * dy) / len2).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let (nx, ny) = (x0 + t * dx, y0 + t * dy);
                let d = ((cx - nx).powi(2) + (cy - ny).powi(2)).sqrt();
                let a = (half + 0.5 - d).clamp(0.0, 1.0);
                let i = py * size + px;
                if a > buf[i] {
                    buf[i] = a;
                }
            }
        }
    }
}

fn disc(buf: &mut [f32], size: usize, cx: f32, cy: f32, r: f32, alpha: f32) {
    let lo = |v: f32| (v.floor().max(0.0)) as usize;
    let hi = |v: f32| (v.ceil().min(size as f32 - 1.0)) as usize;
    for py in lo(cy - r - 1.0)..=hi(cy + r + 1.0) {
        for px in lo(cx - r - 1.0)..=hi(cx + r + 1.0) {
            let d = ((px as f32 + 0.5 - cx).powi(2) + (py as f32 + 0.5 - cy).powi(2)).sqrt();
            let a = (r + 0.5 - d).clamp(0.0, 1.0) * alpha;
            let i = py * size + px;
            if a > buf[i] {
                buf[i] = a;
            }
        }
    }
}

/// Coverage of the mark, one value a pixel, 0.0 to 1.0.
/// `uneaten` is how much of the prompt is left, 0..1, and only shows while grazing.
pub fn coverage(pose: Pose, uneaten: f32, size: usize) -> Vec<f32> {
    let mut buf = vec![0f32; size * size];
    let scale = ((size as f32) / (MAX_X - MIN_X)).min((size as f32) / (MAX_Y - MIN_Y));
    let ox = (size as f32 - (MAX_X - MIN_X) * scale) / 2.0 - MIN_X * scale;
    let oy = (size as f32 - (MAX_Y - MIN_Y) * scale) / 2.0 - MIN_Y * scale;
    let b = skeleton(pose);

    stroke(&mut buf, size, &b[0..4], 5.0, scale, ox, oy); // body
    for k in 0..4 {
        stroke(&mut buf, size, &b[4 + k * 6..10 + k * 6], 1.5, scale, ox, oy); // legs
    }
    stroke(&mut buf, size, &b[28..32], 1.4, scale, ox, oy); // tail
    stroke(&mut buf, size, &b[32..38], 2.6, scale, ox, oy); // neck
    stroke(&mut buf, size, &b[38..42], 2.8, scale, ox, oy); // head
    stroke(&mut buf, size, &b[42..46], 1.2, scale, ox, oy); // ear
    stroke(&mut buf, size, &b[46..50], 1.2, scale, ox, oy); // ear

    // What is left of the prompt, eaten from the near end.
    if pose == Pose::Grazing {
        let n = (uneaten.clamp(0.0, 1.0) * 3.0 - 0.001).ceil() as i32;
        for d in 0..n {
            let cx = (MEAL_X - d as f32 * MEAL_STEP) * scale + ox;
            let cy = 16.4 * scale + oy;
            disc(&mut buf, size, cx, cy, 0.6 * scale, 1.0);
        }
    }
    buf
}

/// The mark as RGBA, in one colour.
pub fn rgba(pose: Pose, uneaten: f32, (r, g, b): (u8, u8, u8), size: usize) -> Vec<u8> {
    coverage(pose, uneaten, size)
        .into_iter()
        .flat_map(|a| [r, g, b, (a * 255.0).round() as u8])
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const POSES: [Pose; 6] = [
        Pose::Lying,
        Pose::Rising,
        Pose::Standing,
        Pose::Grazing,
        Pose::Galloping,
        Pose::Sitting,
    ];

    /// Prints each pose, so the mark can be looked at with `cargo test -- --nocapture`
    /// rather than guessed at.
    #[test]
    fn every_pose_draws_an_animal_inside_the_icon() {
        for pose in POSES {
            let size = 16;
            let cov = coverage(pose, 1.0, size);
            let lit = cov.iter().filter(|a| **a > 0.1).count();
            assert!(
                (20..(size * size)).contains(&lit),
                "{pose:?} covered {lit} of {} pixels",
                size * size
            );
            // nothing may touch the border, or the mark is clipped
            for i in 0..size {
                for (x, y) in [(i, 0), (i, size - 1), (0, i), (size - 1, i)] {
                    assert!(
                        cov[y * size + x] < 0.9,
                        "{pose:?} is clipped at the edge ({x},{y})"
                    );
                }
            }
            println!("\n{pose:?}");
            for y in 0..size {
                let row: String = (0..size)
                    .map(|x| match cov[y * size + x] {
                        a if a > 0.75 => '#',
                        a if a > 0.4 => '+',
                        a if a > 0.1 => '.',
                        _ => ' ',
                    })
                    .collect();
                println!("|{row}|");
            }
        }
    }

    #[test]
    fn grazing_eats_its_dots_as_the_prompt_goes_in() {
        let full = coverage(Pose::Grazing, 1.0, 16).iter().filter(|a| **a > 0.1).count();
        let half = coverage(Pose::Grazing, 0.5, 16).iter().filter(|a| **a > 0.1).count();
        let done = coverage(Pose::Grazing, 0.0, 16).iter().filter(|a| **a > 0.1).count();
        assert!(full > half, "three dots should cover more than two");
        assert!(half > done, "a finished prompt leaves no dots");
        // the other poses never show them
        assert_eq!(
            coverage(Pose::Standing, 1.0, 16),
            coverage(Pose::Standing, 0.0, 16)
        );
    }
}
