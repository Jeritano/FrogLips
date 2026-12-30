//! Whether a program an agent's command started has a window over a question
//! the user is being asked.
//!
//! A sandboxed program may open windows (builds, GUI tests and games need to),
//! and a window may lie over Froglips and let clicks through. What the user
//! reads would then not be what their click answers. So a question with such a
//! window over it is not answered: the in-app approval waits until it is gone,
//! and a native question is asked again.
//!
//! Only windows of processes in the agent's sandbox count, whichever way they
//! were started. Overlays of the user's own programs, the menu bar, the Dock,
//! notifications, the cursor and screen sharing never do, and neither does
//! anything when the window list cannot be read, so a question can always be
//! answered.

use serde::Serialize;

/// The program whose window lies over a question.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Cover {
    pub pid: i32,
    /// The name macOS gives the program; the program chose it.
    pub name: String,
}

/// A rectangle in global display points, from the top left.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// A window that overlaps a question by no more than this many points hides
/// nothing in it.
const EDGE: f64 = 4.0;

impl Area {
    fn overlaps(&self, o: &Area) -> bool {
        let shared = |a: f64, aw: f64, b: f64, bw: f64| (a + aw).min(b + bw) - a.max(b);
        shared(self.x, self.width, o.x, o.width) > EDGE
            && shared(self.y, self.height, o.y, o.height) > EDGE
    }

    fn same_as(&self, o: &Area) -> bool {
        [
            self.x - o.x,
            self.y - o.y,
            self.width - o.width,
            self.height - o.height,
        ]
        .iter()
        .all(|d| d.abs() <= 2.0)
    }

    fn contains_middle_of(&self, o: &Area) -> bool {
        let (x, y) = (o.x + o.width / 2.0, o.y + o.height / 2.0);
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }
}

/// One window on screen.
#[derive(Clone, Debug)]
struct Win {
    pid: i32,
    owner: String,
    layer: i64,
    area: Area,
    drawn: bool,
}

impl Win {
    fn cover(&self) -> Cover {
        Cover {
            pid: self.pid,
            name: self.owner.clone(),
        }
    }
}

/// The first window over `area` that is in front of `windows[target]` and
/// belongs to a process `caged` names. `windows` is ordered front to back; a
/// window on a higher layer is in front wherever it is listed.
fn over(windows: &[Win], target: usize, area: &Area, caged: &dyn Fn(i32) -> bool) -> Option<Cover> {
    let own = windows.get(target)?.layer;
    windows
        .iter()
        .enumerate()
        .filter(|(i, w)| w.layer > own || (w.layer == own && *i < target))
        .find(|(_, w)| w.drawn && w.area.overlaps(area) && caged(w.pid))
        .map(|(_, w)| w.cover())
}

/// [`over`] for the question at `question` in the window of process `own`
/// whose frame is `frame`.
fn over_own(
    windows: &[Win],
    own: i32,
    frame: &Area,
    question: &Area,
    caged: &dyn Fn(i32) -> bool,
) -> Option<Cover> {
    let target = windows
        .iter()
        .position(|w| w.pid == own && w.area.same_as(frame))
        .or_else(|| {
            windows
                .iter()
                .rposition(|w| w.pid == own && w.area.contains_middle_of(question))
        })?;
    over(windows, target, question, caged)
}

/// The program that draws macOS's own alerts, native questions among them.
const ALERTS: &str = "UserNotificationCenter";
/// `kCGModalPanelWindowLevel`, the layer it draws them on.
const ALERT_LAYER: i64 = 8;

/// [`over`] for whichever native alerts are on screen. While none is listed
/// as drawn, any window on a layer above theirs counts, wherever it is.
fn over_alert(windows: &[Win], caged: &dyn Fn(i32) -> bool) -> Option<Cover> {
    let alerts: Vec<usize> = (0..windows.len())
        .filter(|&i| windows[i].owner == ALERTS && windows[i].drawn)
        .collect();
    if alerts.is_empty() {
        return windows
            .iter()
            .find(|w| w.drawn && w.layer > ALERT_LAYER && caged(w.pid))
            .map(Win::cover);
    }
    alerts
        .into_iter()
        .find_map(|i| over(windows, i, &windows[i].area, caged))
}

#[cfg(target_os = "macos")]
fn on_screen() -> Vec<Win> {
    super::computer::screen_windows()
        .unwrap_or_default()
        .into_iter()
        .map(|w| Win {
            drawn: w.visible(),
            pid: w.pid,
            layer: w.layer,
            owner: w.owner,
            area: Area {
                x: w.bounds.origin.x,
                y: w.bounds.origin.y,
                width: w.bounds.size.width,
                height: w.bounds.size.height,
            },
        })
        .collect()
}

#[cfg(not(target_os = "macos"))]
fn on_screen() -> Vec<Win> {
    Vec::new()
}

fn caged(pid: i32) -> bool {
    u32::try_from(pid).is_ok_and(super::cage::is_caged)
}

/// The agent-started program with a window over the question at `question`,
/// in this app's window whose frame is `frame`.
pub fn question_cover(frame: &Area, question: &Area) -> Option<Cover> {
    over_own(
        &on_screen(),
        std::process::id() as i32,
        frame,
        question,
        &caged,
    )
}

/// The agent-started program with a window over a native question.
pub(crate) fn alert_cover() -> Option<Cover> {
    over_alert(&on_screen(), &caged)
}

/// Stop the program behind a cover, at the user's request. Only a process in
/// the agent's sandbox is stopped.
pub fn stop(pid: i32) -> bool {
    // SAFETY: plain system call; `pid` is a positive id of a process in the
    // agent's sandbox.
    pid > 0 && caged(pid) && unsafe { libc::kill(pid, libc::SIGKILL) } == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWN: i32 = 10;
    const AGENT: i32 = 20;
    const OTHER: i32 = 30;

    fn area(x: f64, y: f64, width: f64, height: f64) -> Area {
        Area {
            x,
            y,
            width,
            height,
        }
    }

    fn win(pid: i32, owner: &str, area: Area) -> Win {
        Win {
            pid,
            layer: 0,
            owner: owner.into(),
            area,
            drawn: true,
        }
    }

    fn agent(pid: i32) -> bool {
        pid == AGENT
    }

    #[test]
    fn a_window_an_agents_program_put_over_the_question_is_found() {
        let frame = area(100.0, 100.0, 1000.0, 700.0);
        let question = area(350.0, 250.0, 500.0, 300.0);
        let cover = |front: Vec<Win>, behind: Vec<Win>| {
            let mut all = front;
            all.push(win(OWN, "Froglips", frame));
            all.extend(behind);
            over_own(&all, OWN, &frame, &question, &agent).map(|c| c.pid)
        };
        let fake = || win(AGENT, "python3", area(300.0, 200.0, 600.0, 400.0));
        assert_eq!(cover(vec![fake()], vec![]), Some(AGENT));
        // Behind Froglips, as an ordinary window is once Froglips is clicked.
        assert_eq!(cover(vec![], vec![fake()]), None);
        // Next to the question, or touching its edge.
        let beside = win(AGENT, "game", area(0.0, 0.0, 340.0, 900.0));
        let edge = win(AGENT, "game", area(0.0, 0.0, 353.0, 900.0));
        assert_eq!(cover(vec![beside, edge], vec![]), None);
        // Not drawn.
        let mut hidden = fake();
        hidden.drawn = false;
        assert_eq!(cover(vec![hidden], vec![]), None);
        // The user's own overlays, however much they cover.
        let screen = area(0.0, 0.0, 3000.0, 2000.0);
        let overlays = ["Dock", "zoom.us", "Window Server", "Recorder"]
            .map(|o| win(OTHER, o, screen))
            .to_vec();
        assert_eq!(cover(overlays.clone(), vec![]), None);
        // One of ours in front of them is still found.
        let mut both = overlays;
        both.push(fake());
        assert_eq!(cover(both, vec![]), Some(AGENT));
        // On a higher layer it is in front wherever the list has it.
        let mut high = fake();
        high.layer = 1000;
        assert_eq!(cover(vec![], vec![high]), Some(AGENT));
    }

    #[test]
    fn the_window_that_asks_is_told_from_the_apps_others() {
        let main = area(0.0, 0.0, 1200.0, 800.0);
        let chat = area(200.0, 100.0, 600.0, 600.0);
        let question = area(300.0, 200.0, 400.0, 300.0);
        let all = [
            win(OWN, "Froglips", chat),
            win(AGENT, "game", question),
            win(OWN, "Froglips", main),
        ];
        assert_eq!(over_own(&all, OWN, &chat, &question, &agent), None);
        assert!(over_own(&all, OWN, &main, &question, &agent).is_some());
        // The frame is not in the list: the rearmost window under the question.
        let gone = area(5.0, 5.0, 50.0, 50.0);
        assert!(over_own(&all, OWN, &gone, &question, &agent).is_some());
        // No window of the app is on screen.
        assert_eq!(over_own(&all[1..2], OWN, &main, &question, &agent), None);
    }

    #[test]
    fn a_window_over_a_native_alert_is_found() {
        let mut alert = win(OTHER, ALERTS, area(500.0, 200.0, 260.0, 300.0));
        alert.layer = ALERT_LAYER;
        let mut fake = win(AGENT, "python3", area(480.0, 180.0, 300.0, 340.0));
        fake.layer = 1000;
        let found = |all: &[Win]| over_alert(all, &agent).map(|c| c.name);
        assert_eq!(
            found(&[fake.clone(), alert.clone()]),
            Some("python3".into())
        );
        assert_eq!(
            found(&[alert.clone(), fake.clone()]),
            Some("python3".into())
        );
        // A floating window of a game stays below an alert.
        fake.layer = 3;
        assert_eq!(found(&[fake.clone(), alert.clone()]), None);
        assert_eq!(found(&[fake.clone()]), None);
        // The alert is not listed as drawn: only a window above its layer counts.
        alert.drawn = false;
        assert_eq!(found(&[fake.clone(), alert.clone()]), None);
        fake.layer = 25;
        assert_eq!(found(&[alert, fake]), Some("python3".into()));
    }

    /// Only a program in the agent's sandbox is stopped.
    #[cfg(target_os = "macos")]
    #[test]
    fn only_a_program_in_the_sandbox_is_stopped() {
        let stopped = |program: &str, args: &[&str]| {
            let mut child = std::process::Command::new(program)
                .args(args)
                .spawn()
                .unwrap();
            std::thread::sleep(std::time::Duration::from_millis(500));
            let stopped = stop(child.id() as i32);
            std::thread::sleep(std::time::Duration::from_millis(200));
            let gone = child.try_wait().unwrap().is_some();
            let _ = child.kill();
            let _ = child.wait();
            (stopped, gone)
        };
        assert_eq!(stopped("/bin/sleep", &["20"]), (false, false));
        let mark = super::super::cage::CageMark::new();
        let profile = mark.mark_profile("(version 1)\n(allow default)\n");
        let caged = ["-p", &profile, "/bin/sleep", "20"];
        assert_eq!(
            stopped(super::super::shell::SANDBOX_EXEC, &caged),
            (true, true)
        );
        assert!(!stop(0) && !stop(-1));
    }
}
