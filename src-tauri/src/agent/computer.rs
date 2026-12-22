//! macOS desktop "Computer Use" driver — synthesizes mouse/keyboard/scroll
//! input via CoreGraphics CGEvent and feeds the model a downscaled screenshot
//! of the screen so it can perceive→act in a loop.
//!
//! This is the most powerful capability in the app: it can move the cursor and
//! type on the user's behalf. It is gated FOUR ways and none of these live
//! here — they wrap every call:
//!   1. `settings.computer_use_enabled` (default OFF; per-run opt-in).
//!   2. The agent-loop confirmation modal (every cu_* tool is `dangerous`).
//!   3. The Rust approval-token binding (`verify_bound` in commands/agent.rs).
//!   4. macOS Accessibility TCC — posting input requires the user to grant
//!      Froglips in System Settings → Privacy & Security → Accessibility.
//!
//! This module's own job is narrow: do the OS-level work, fail CLOSED, and
//! never silently no-op. If Accessibility isn't granted, every action returns
//! `ok:false` with guidance rather than posting an event the OS drops.
//!
//! Input never reaches Froglips itself: a pointer action whose point lies on
//! any Froglips window, on an element accessibility reports as Froglips', or
//! on the menu bar's app menus (Froglips' once an approval is answered) is
//! refused, keyboard input is posted only to the app the approval names
//! (brought to the front first), and nothing is posted while a native
//! Froglips question is waiting for its answer or a window of one of the
//! macOS prompt processes in `CONSENT_AGENTS` is on screen.
//!
//! Coordinate model: the model works in the PIXEL space of the last
//! `cu_screenshot` (what it actually sees). `cu_screenshot` records that
//! image's dimensions plus the main display's size in POINTS; the action tools
//! map an incoming image-pixel coordinate to a global display point before
//! posting. A click before any screenshot has no mapping and is rejected.

#![cfg(target_os = "macos")]

use base64::Engine;
use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::number::CFNumber;
use core_foundation::string::{CFString, CFStringRef};
use core_graphics::display::CGDisplay;
use core_graphics::event::{
    CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton, EventField,
    ScrollEventUnit,
};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::{CGPoint, CGRect};
use core_graphics::window::{
    copy_window_info, kCGNullWindowID, kCGWindowAlpha, kCGWindowBounds, kCGWindowLayer,
    kCGWindowListExcludeDesktopElements, kCGWindowListOptionOnScreenOnly, kCGWindowOwnerName,
    kCGWindowOwnerPID,
};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use std::ffi::c_void;
use std::time::{Duration, Instant};

/// An accessibility element (`AXUIElementRef`), a CoreFoundation object.
type AxElement = *const c_void;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: core_foundation::dictionary::CFDictionaryRef)
        -> bool;
    fn AXUIElementCreateSystemWide() -> AxElement;
    fn AXUIElementSetMessagingTimeout(element: AxElement, seconds: f32) -> i32;
    fn AXUIElementCopyElementAtPosition(
        application: AxElement,
        x: f32,
        y: f32,
        element: *mut AxElement,
    ) -> i32;
    fn AXUIElementGetPid(element: AxElement, pid: *mut i32) -> i32;
    fn AXUIElementCopyAttributeValue(
        element: AxElement,
        attribute: CFStringRef,
        value: *mut core_foundation::base::CFTypeRef,
    ) -> i32;
}

/// Mapping captured by the most recent `cu_screenshot`, used to translate the
/// model's image-pixel coordinates into global display points.
#[derive(Clone, Copy)]
struct ShotGeom {
    img_w: f64,
    img_h: f64,
    point_w: f64,
    point_h: f64,
    origin_x: f64,
    origin_y: f64,
}

static LAST_SHOT: Mutex<Option<ShotGeom>> = Mutex::new(None);

/// Longest-side cap for the screenshot sent to the model. Keeps vision-token
/// cost bounded (a Retina capture is otherwise ~3000px wide) while preserving
/// enough detail to target UI elements. The coordinate mapping makes the
/// downscale transparent to the caller.
const MAX_SHOT_EDGE: u32 = 1568;

const PERM_MSG: &str = "Accessibility permission not granted — open System Settings → Privacy & Security → Accessibility and enable Froglips, then try again. (Check status / re-prompt from Agent settings → Computer Use, in the Advanced view.)";
const NO_SHOT_MSG: &str =
    "No screenshot taken yet — call cu_screenshot first so the coordinate space is known.";
const ON_FROGLIPS_MSG: &str = "Refused: that point is on a Froglips window. Computer Use never \
     clicks, drags, scrolls or moves the pointer on Froglips itself. Ask the person to move the \
     Froglips window so it does not cover the target, take a new cu_screenshot, then try again.";
const ON_FROGLIPS_ITEM_MSG: &str = "Refused: macOS reports that point is part of Froglips \
     (one of its menus or controls). Computer Use never sends pointer input to Froglips \
     itself. Take a new cu_screenshot and aim at the app you mean.";
const MENU_BAR_MSG: &str = "Refused: that point is on the menu bar, whose menus belong to the \
     app in front, and that is Froglips once the person answers an approval there. Computer Use \
     sends no pointer input to the menu bar's app menus. Work in the app's window instead, or \
     use the menu command's keyboard shortcut with cu_key (keys go to the app the approval \
     names).";
const QUESTION_MSG: &str = "Refused: a Froglips confirmation is open, so no desktop input is \
     sent until the person answers it. Try again after it is answered.";
const NO_WINDOWS_MSG: &str = "Refused: the windows on screen could not be read, so it is not \
     known whether the input would land on Froglips. Nothing was sent.";
const OWN_TARGET_MSG: &str =
    "Refused: Computer Use never types or presses keys in Froglips itself.";
const NO_INPUT_APP_MSG: &str = "Refused: no other app has a window on screen to type into. \
     Open the app, click into its field (cu_click), then try again.";
const DRAG_POINTS_MSG: &str = "Refused: a drag needs exactly its start and end points.";
const CONSENT_TARGET_MSG: &str = "Refused: Computer Use never types or presses keys in a \
     macOS permission, password or security prompt. Ask the person to answer it themselves.";
/// How long an app named for typing may take to come to the front.
const FRONT_WAIT: Duration = Duration::from_millis(1500);

/// Public: is the process trusted for Accessibility? When `prompt` is true and
/// it is NOT trusted, macOS shows its one-time "open Accessibility settings"
/// dialog (the only way an app can nudge the user toward the grant).
pub fn check_permission(prompt: bool) -> bool {
    unsafe {
        if !prompt {
            return AXIsProcessTrusted();
        }
        let key = CFString::new("AXTrustedCheckOptionPrompt");
        let val = CFBoolean::true_value();
        let dict = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), val.as_CFType())]);
        AXIsProcessTrustedWithOptions(dict.as_concrete_TypeRef())
    }
}

fn source() -> Result<CGEventSource, String> {
    CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .map_err(|_| "failed to create CGEventSource".to_string())
}

/// Parse a PNG's IHDR for (width, height). Returns None if the bytes aren't a
/// PNG with a readable header.
fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    // 8-byte signature, then IHDR: len(4)+"IHDR"(4)+width(4)+height(4).
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((w, h))
}

#[derive(Serialize)]
pub struct CuScreenshotResult {
    pub ok: bool,
    pub path: String,
    pub bytes: u64,
    /// Pixel dimensions of the (downscaled) image the model receives. Click
    /// coordinates are interpreted in THIS space.
    pub img_w: u32,
    pub img_h: u32,
    /// Main-display dimensions in points (the CGEvent coordinate space).
    pub point_w: u32,
    pub point_h: u32,
    pub image_b64: String,
    pub mime: String,
}

/// Owner-only temp directory for one capture; removed (with its contents) on
/// drop.
struct PrivateShotDir(std::path::PathBuf);

impl PrivateShotDir {
    fn create() -> std::io::Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("froglips-cu-{}-{stamp}", std::process::id()));
        // `create` (not `create_all`) fails if the path already exists, so a
        // pre-planted directory or link is never reused.
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for PrivateShotDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Capture the main display, downscale, and return base64 PNG + the geometry
/// needed to map click coordinates back to display points.
pub async fn screenshot() -> Result<Value, String> {
    // The capture lives in an owner-only (0700) directory that is removed on
    // every return path, so no copy of the screen is left on disk.
    let shot_dir = PrivateShotDir::create().map_err(|e| format!("screenshot dir failed: {e}"))?;
    let target = shot_dir.0.join("screen.png");
    let path_str = target.to_string_lossy().into_owned();

    // Capture: -x silent, -t png. Main display only (consistent coordinate
    // space). No -i so it can never block on interactive selection.
    let status = tokio::process::Command::new("/usr/sbin/screencapture")
        .arg("-x")
        .arg("-t")
        .arg("png")
        .arg(&path_str)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|e| format!("screencapture failed: {e}"))?;
    if !status.success() {
        return Err(format!(
            "screencapture exited {status} (Screen Recording permission may be required)"
        ));
    }

    // Downscale to cap vision-token cost. Best-effort: if sips is unavailable
    // or errors, fall through with the full-resolution capture.
    let _ = tokio::process::Command::new("/usr/bin/sips")
        .arg("-Z")
        .arg(MAX_SHOT_EDGE.to_string())
        .arg(&path_str)
        .kill_on_drop(true)
        .status()
        .await;

    let bytes = tokio::fs::read(&target)
        .await
        .map_err(|e| format!("read screenshot failed: {e}"))?;
    drop(shot_dir);
    let (img_w, img_h) = png_dimensions(&bytes).ok_or("unreadable PNG header")?;

    // Display geometry in points (CGEvent coordinate space). Done on a blocking
    // thread — CGDisplay is a C call, kept off the async reactor.
    let (point_w, point_h, origin_x, origin_y) = tokio::task::spawn_blocking(|| {
        let b = CGDisplay::main().bounds();
        (b.size.width, b.size.height, b.origin.x, b.origin.y)
    })
    .await
    .map_err(|e| format!("display geometry task failed: {e}"))?;

    *LAST_SHOT.lock() = Some(ShotGeom {
        img_w: img_w as f64,
        img_h: img_h as f64,
        point_w,
        point_h,
        origin_x,
        origin_y,
    });

    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let res = CuScreenshotResult {
        ok: true,
        // Kept for result-shape compatibility; the file is already removed.
        path: String::new(),
        bytes: bytes.len() as u64,
        img_w,
        img_h,
        point_w: point_w as u32,
        point_h: point_h as u32,
        image_b64: b64,
        mime: "image/png".to_string(),
    };
    serde_json::to_value(res).map_err(|e| e.to_string())
}

/// One on-screen window as the window server lists it, in global display
/// points (the CGEvent coordinate space).
#[derive(Clone, Debug)]
struct ScreenWindow {
    pid: i32,
    layer: i64,
    bounds: CGRect,
    /// Opacity, 0.0 (fully transparent) to 1.0.
    alpha: f64,
    owner: String,
}

impl ScreenWindow {
    fn contains(&self, p: CGPoint) -> bool {
        let b = &self.bounds;
        p.x >= b.origin.x
            && p.x < b.origin.x + b.size.width
            && p.y >= b.origin.y
            && p.y < b.origin.y + b.size.height
    }

    /// Drawn and larger than a single point.
    fn visible(&self) -> bool {
        self.alpha > 0.0 && self.bounds.size.width > 1.0 && self.bounds.size.height > 1.0
    }
}

fn own_pid() -> i32 {
    std::process::id() as i32
}

/// Every window on screen, front to back, or None when the list cannot be
/// read whole (then nothing may be posted).
fn screen_windows() -> Option<Vec<ScreenWindow>> {
    let list = copy_window_info(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    )?;
    // SAFETY: documented CoreGraphics key constants, valid for the process.
    let (k_pid, k_layer, k_bounds, k_alpha, k_owner) = unsafe {
        (
            kCGWindowOwnerPID,
            kCGWindowLayer,
            kCGWindowBounds,
            kCGWindowAlpha,
            kCGWindowOwnerName,
        )
    };
    let mut out = Vec::new();
    for item in list.iter() {
        // SAFETY: each element of the window list is a CFDictionary.
        let dict: CFDictionary =
            unsafe { CFDictionary::wrap_under_get_rule(*item as CFDictionaryRef) };
        let value = |k: CFStringRef| -> Option<CFType> {
            dict.find(k as *const c_void)
                // SAFETY: dictionary values are CF objects owned by the dictionary.
                .map(|v| unsafe { CFType::wrap_under_get_rule(*v) })
        };
        let number = |k: CFStringRef| value(k)?.downcast::<CFNumber>()?.to_i64();
        let pid = i32::try_from(number(k_pid)?).ok()?;
        let bounds =
            CGRect::from_dict_representation(&value(k_bounds)?.downcast::<CFDictionary>()?)?;
        out.push(ScreenWindow {
            pid,
            layer: number(k_layer).unwrap_or(0),
            bounds,
            // A window whose opacity is not listed counts as drawn.
            alpha: value(k_alpha)
                .and_then(|v| v.downcast::<CFNumber>())
                .and_then(|n| n.to_f64())
                .unwrap_or(1.0),
            owner: value(k_owner)
                .and_then(|v| v.downcast::<CFString>())
                .map(|s| s.to_string())
                .unwrap_or_default(),
        });
    }
    Some(out)
}

/// True when `p` lies on any on-screen window of process `own`, in front of
/// other windows or not: activating Froglips (as answering an approval does)
/// can bring such a window forward before the input lands.
fn on_own_window(windows: &[ScreenWindow], own: i32, p: CGPoint) -> bool {
    windows.iter().any(|w| w.pid == own && w.contains(p))
}

/// The process whose drawn normal window is in front of all others apart from
/// process `own`'s: where typing is meant to go once Froglips steps aside.
fn input_window(windows: &[ScreenWindow], own: i32) -> Option<&ScreenWindow> {
    windows
        .iter()
        .find(|w| w.pid != own && w.pid > 0 && w.layer == 0 && w.visible())
}

/// `kCGCursorWindowLevel`: the cursor and the display shield are drawn at or
/// above it, over everything, and are not what a click is for.
const CURSOR_LAYER: i64 = 2_147_483_630;

/// The window a click at `p` reaches when accessibility cannot say: the front
/// drawn window there, passing over transparent windows, the cursor and the
/// display shield.
fn front_window_at(windows: &[ScreenWindow], p: CGPoint) -> Option<&ScreenWindow> {
    windows
        .iter()
        .find(|w| w.contains(p) && w.alpha > 0.0 && w.layer < CURSOR_LAYER)
}

/// `kCGMainMenuWindowLevel`: the menu bar, drawn by the window server with
/// the menus of whichever app is in front.
const MENU_BAR_LAYER: i64 = 24;
/// `kCGStatusWindowLevel`: status icons on the menu bar, each owned by its app.
const STATUS_ITEM_LAYER: i64 = 25;

/// True when a press at `p` reaches the menu bar's app menus: `p` is on the
/// menu bar, the front drawn window there is not a status icon's, and
/// accessibility (`hit`) does not report another app's status icon there.
fn on_menu_bar(windows: &[ScreenWindow], own: i32, p: CGPoint, hit: Option<Hit>) -> bool {
    windows
        .iter()
        .any(|w| w.layer == MENU_BAR_LAYER && w.contains(p))
        && front_window_at(windows, p).is_none_or(|w| w.layer != STATUS_ITEM_LAYER)
        && !hit.is_some_and(|h| h.status_icon && h.pid != own)
}

/// Why pointer input that presses or lands at `p` may not be posted, or None.
/// `hit` is what accessibility reports at `p` (None: it cannot say). The menu
/// bar's app menus are refused whoever is in front: answering an approval
/// puts Froglips there.
fn landing_refusal(
    windows: &[ScreenWindow],
    own: i32,
    p: CGPoint,
    hit: Option<Hit>,
) -> Option<&'static str> {
    if on_menu_bar(windows, own, p, hit) {
        return Some(MENU_BAR_MSG);
    }
    if hit.is_some_and(|h| h.pid == own) {
        return Some(ON_FROGLIPS_ITEM_MSG);
    }
    None
}

/// macOS processes that ask the person to allow something or to give a
/// password: privacy and automation prompts, keychain and administrator
/// passwords, Touch ID, accessibility and location grants, opening downloaded
/// apps, file-server sign-in, accessory, Bluetooth and Wi-Fi prompts and Wi-Fi
/// sign-in pages. As (bundle id, process name). Only processes that keep no
/// window on screen while idle belong here.
const CONSENT_AGENTS: &[(&str, &str)] = &[
    ("com.apple.UserNotificationCenter", "UserNotificationCenter"),
    (
        "com.apple.tcc.AuthorizationPromptService",
        "AuthorizationPromptService",
    ),
    ("com.apple.SecurityAgent", "SecurityAgent"),
    ("com.apple.LocalAuthentication.UIAgent", "coreautha"),
    (
        "com.apple.accessibility.universalAccessAuthWarn",
        "universalAccessAuthWarn",
    ),
    ("com.apple.coreservices.uiagent", "CoreServicesUIAgent"),
    ("com.apple.CoreLocationAgent", "CoreLocationAgent"),
    ("com.apple.NetAuthAgent", "NetAuthAgent"),
    ("com.apple.IOUIAgent", "IOUIAgent"),
    ("com.apple.BluetoothUIServer", "BluetoothUIServer"),
    ("com.apple.OBEXAgent", "OBEXAgent"),
    ("com.apple.wifi.WiFiAgent", "WiFiAgent"),
    (
        "com.apple.CaptiveNetworkAssistant",
        "Captive Network Assistant",
    ),
];

fn is_consent_agent(owner: &str, bundle: Option<&str>) -> bool {
    CONSENT_AGENTS
        .iter()
        .any(|(id, name)| owner == *name || bundle == Some(*id))
}

/// The first drawn window of a macOS consent process, or None. `bundle_of`
/// gives a process's bundle id.
fn consent_window(
    windows: &[ScreenWindow],
    mut bundle_of: impl FnMut(i32) -> Option<String>,
) -> Option<&ScreenWindow> {
    windows
        .iter()
        .filter(|w| w.visible())
        .find(|w| is_consent_agent(&w.owner, bundle_of(w.pid).as_deref()))
}

fn bundle_of(pid: i32) -> Option<String> {
    running_app(pid).and_then(|(_, bundle)| bundle)
}

fn consent_msg(w: &ScreenWindow) -> String {
    format!(
        "Refused: a window of {}, which shows macOS permission, password and security \
         prompts, is on screen. Computer Use sends no input while one is showing. Ask the \
         person to answer it themselves, then try again.",
        w.owner
    )
}

/// The windows on screen, or why no desktop input may be posted now whatever
/// its target: a Froglips question or a macOS consent prompt is showing, or
/// the window list cannot be read.
fn input_windows() -> Result<Vec<ScreenWindow>, String> {
    if crate::mcp::confirm::question_shown() {
        return Err(QUESTION_MSG.into());
    }
    let windows = screen_windows().ok_or(NO_WINDOWS_MSG)?;
    if let Some(w) = consent_window(&windows, bundle_of) {
        return Err(consent_msg(w));
    }
    Ok(windows)
}

/// Checks pointer input posted at every point of `path`, whose press or click
/// lands at `landing` (a click's point, a drag's two ends). Gives the windows
/// on screen and the process accessibility reports at each landing point, or
/// why the input may not be posted.
fn check_pointer(
    path: &[CGPoint],
    landing: &[CGPoint],
) -> Result<(Vec<ScreenWindow>, Vec<Option<Hit>>), String> {
    let windows = input_windows()?;
    let own = own_pid();
    if path.iter().any(|p| on_own_window(&windows, own, *p)) {
        return Err(ON_FROGLIPS_MSG.into());
    }
    let hits = landing
        .iter()
        .map(|&p| {
            let hit = hit_test(p);
            match landing_refusal(&windows, own, p, hit) {
                Some(msg) => Err(msg.to_string()),
                None => Ok(hit),
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok((windows, hits))
}

/// Why pointer input may not be posted now, as it is posted.
fn pointer_refusal(path: &[CGPoint], landing: &[CGPoint]) -> Option<String> {
    check_pointer(path, landing).err()
}

/// The points a drag from `start` to `end` moves through after pressing at
/// `start`, ending at `end`. A handful of steps, so apps that track drag
/// velocity (selection, sliders) register a real drag, not a teleport.
fn drag_path(start: CGPoint, end: CGPoint) -> Vec<CGPoint> {
    const STEPS: i32 = 12;
    (1..=STEPS)
        .map(|s| {
            let t = s as f64 / STEPS as f64;
            CGPoint::new(
                start.x + (end.x - start.x) * t,
                start.y + (end.y - start.y) * t,
            )
        })
        .collect()
}

/// Every point a drag from `start` to `end` posts at: the press, then its path.
fn drag_points(start: CGPoint, end: CGPoint) -> Vec<CGPoint> {
    std::iter::once(start)
        .chain(drag_path(start, end))
        .collect()
}

/// What macOS accessibility reports at a point: the process whose element is
/// there, and whether that element is a menu-bar status icon.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Hit {
    pid: i32,
    status_icon: bool,
}

/// What accessibility reports at global point `p`, or None when it cannot say.
fn hit_test(p: CGPoint) -> Option<Hit> {
    // SAFETY: documented HIServices calls. The system-wide element, the
    // element found and its subrole value are Create/Copy-rule CF objects,
    // each released once here (the subrole by its wrapper).
    unsafe {
        let system = AXUIElementCreateSystemWide();
        if system.is_null() {
            return None;
        }
        AXUIElementSetMessagingTimeout(system, 0.5);
        let mut found: AxElement = std::ptr::null();
        let err = AXUIElementCopyElementAtPosition(system, p.x as f32, p.y as f32, &mut found);
        core_foundation::base::CFRelease(system);
        if err != 0 || found.is_null() {
            return None;
        }
        let mut pid = 0;
        let pid_err = AXUIElementGetPid(found, &mut pid);
        let subrole = CFString::from_static_string("AXSubrole");
        let mut value: core_foundation::base::CFTypeRef = std::ptr::null();
        let sub_err =
            AXUIElementCopyAttributeValue(found, subrole.as_concrete_TypeRef(), &mut value);
        let value = (!value.is_null()).then(|| CFType::wrap_under_create_rule(value));
        core_foundation::base::CFRelease(found);
        let status_icon = sub_err == 0
            && value
                .and_then(|v| v.downcast::<CFString>())
                .is_some_and(|s| s == CFString::from_static_string("AXMenuExtra"));
        (pid_err == 0 && pid > 0).then_some(Hit { pid, status_icon })
    }
}

/// Name and bundle id of running app `pid`, or None once it has quit.
fn running_app(pid: i32) -> Option<(String, Option<String>)> {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyObject, Bool};
    use objc2::{class, msg_send};
    use objc2_foundation::NSString;
    autoreleasepool(|_| {
        // SAFETY: documented NSRunningApplication class and instance methods
        // with their documented argument and return types; results may be nil.
        unsafe {
            let app: Option<Retained<AnyObject>> = msg_send![class!(NSRunningApplication), runningApplicationWithProcessIdentifier: pid];
            let app = app?;
            let gone: Bool = msg_send![&*app, isTerminated];
            if gone.as_bool() {
                return None;
            }
            let name: Option<Retained<NSString>> = msg_send![&*app, localizedName];
            let bundle: Option<Retained<NSString>> = msg_send![&*app, bundleIdentifier];
            Some((
                name.map(|n| n.to_string()).unwrap_or_default(),
                bundle.map(|b| b.to_string()),
            ))
        }
    })
}

/// Process id of the active (frontmost) app.
fn frontmost_pid() -> Option<i32> {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    autoreleasepool(|_| {
        // SAFETY: documented NSWorkspace / NSRunningApplication methods.
        unsafe {
            let ws: Option<Retained<AnyObject>> = msg_send![class!(NSWorkspace), sharedWorkspace];
            let app: Option<Retained<AnyObject>> = msg_send![&*ws?, frontmostApplication];
            let pid: i32 = msg_send![&*app?, processIdentifier];
            Some(pid)
        }
    })
}

/// Ask macOS to make app `pid` the active app. Call on the main thread.
pub fn activate(pid: i32) {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyObject, Bool};
    use objc2::{class, msg_send, sel};
    autoreleasepool(|_| {
        // SAFETY: documented AppKit methods; the macOS 14 ones are sent only
        // after respondsToSelector: says they exist.
        unsafe {
            let target: Option<Retained<AnyObject>> = msg_send![class!(NSRunningApplication), runningApplicationWithProcessIdentifier: pid];
            let Some(target) = target else { return };
            let current: Option<Retained<AnyObject>> =
                msg_send![class!(NSRunningApplication), currentApplication];
            let from: Bool =
                msg_send![&*target, respondsToSelector: sel!(activateFromApplication:options:)];
            match current {
                Some(current) if from.as_bool() => {
                    let ns_app: Option<Retained<AnyObject>> =
                        msg_send![class!(NSApplication), sharedApplication];
                    if let Some(ns_app) = ns_app {
                        let can: Bool = msg_send![
                            &*ns_app,
                            respondsToSelector: sel!(yieldActivationToApplication:)
                        ];
                        if can.as_bool() {
                            let _: () = msg_send![&*ns_app, yieldActivationToApplication: &*target];
                        }
                    }
                    let _: Bool =
                        msg_send![&*target, activateFromApplication: &*current, options: 0usize];
                }
                // NSApplicationActivateIgnoringOtherApps, for macOS 13.
                _ => {
                    let _: Bool = msg_send![&*target, activateWithOptions: 2usize];
                }
            }
        }
    })
}

/// The app keyboard input is meant for, as an approval names it.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct InputApp {
    pub pid: i32,
    pub name: String,
    pub bundle_id: Option<String>,
}

/// The app whose window is in front of all others apart from Froglips'. Typing
/// and keys go there, and only there.
pub fn input_target() -> Result<InputApp, String> {
    let windows = input_windows()?;
    let w = input_window(&windows, own_pid()).ok_or(NO_INPUT_APP_MSG)?;
    let (name, bundle_id) = running_app(w.pid).ok_or(NO_INPUT_APP_MSG)?;
    Ok(InputApp {
        pid: w.pid,
        name: if name.is_empty() {
            w.owner.clone()
        } else {
            name
        },
        bundle_id,
    })
}

/// For each image-pixel point, the app a click there reaches: the one macOS
/// accessibility reports under it, else the app with the front drawn window
/// there, else "the desktop". Refused like the action itself (for a drag,
/// along its whole path) when input may not be posted, a point lies on a
/// Froglips window or element, or a point is on the menu bar's app menus.
pub fn point_owners(points: &[(f64, f64)], drag: bool) -> Result<Vec<String>, String> {
    let mapped: Option<Vec<CGPoint>> = points.iter().map(|&(x, y)| map_point(x, y)).collect();
    let mapped = mapped.ok_or(NO_SHOT_MSG)?;
    let checked = match (drag, mapped.as_slice()) {
        (false, _) => mapped.clone(),
        (true, &[start, end]) => drag_points(start, end),
        (true, _) => return Err(DRAG_POINTS_MSG.into()),
    };
    let (windows, hits) = check_pointer(&checked, &mapped)?;
    let own = own_pid();
    mapped
        .iter()
        .zip(hits)
        .map(|(&p, hit)| {
            let pid = hit
                .map(|h| h.pid)
                .or_else(|| front_window_at(&windows, p).map(|w| w.pid));
            match pid {
                Some(pid) if pid == own => Err(ON_FROGLIPS_MSG.to_string()),
                Some(pid) => Ok(app_name(pid, &windows)),
                None => Ok("the desktop".to_string()),
            }
        })
        .collect()
}

/// What to call process `pid` in an approval.
fn app_name(pid: i32, windows: &[ScreenWindow]) -> String {
    running_app(pid)
        .map(|(name, _)| name)
        .filter(|n| !n.is_empty())
        .or_else(|| {
            windows
                .iter()
                .find(|w| w.pid == pid && !w.owner.is_empty())
                .map(|w| w.owner.clone())
        })
        .unwrap_or_else(|| format!("process {pid}"))
}

/// Make `pid` ready for keyboard input: not Froglips and not a macOS consent
/// prompt, still running, and the active app (`bring_front` asks for that on
/// the main thread), with no question or consent prompt showing.
fn ready_for_keys(pid: i32, bring_front: impl FnOnce(i32)) -> Result<(), String> {
    if pid <= 0 || pid == own_pid() {
        return Err(OWN_TARGET_MSG.into());
    }
    input_windows()?;
    let Some((name, bundle)) = running_app(pid) else {
        return Err("Refused: the app named in the approval has quit. Nothing was sent.".into());
    };
    if is_consent_agent(&name, bundle.as_deref()) {
        return Err(CONSENT_TARGET_MSG.into());
    }
    if frontmost_pid() == Some(pid) {
        return Ok(());
    }
    bring_front(pid);
    let start = Instant::now();
    while start.elapsed() < FRONT_WAIT {
        if frontmost_pid() == Some(pid) {
            // A prompt may have come up while the app was coming forward.
            return input_windows().map(|_| ());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Err(format!(
        "Refused: {name} could not be brought to the front, so nothing was sent. \
         Ask the person to click into {name}, then try again."
    ))
}

/// Map an image-pixel coordinate to a global display point, clamped to the
/// display bounds. Returns None when no screenshot has established a mapping.
fn map_point(x: f64, y: f64) -> Option<CGPoint> {
    let g = (*LAST_SHOT.lock())?;
    let sx = if g.img_w > 0.0 {
        g.point_w / g.img_w
    } else {
        1.0
    };
    let sy = if g.img_h > 0.0 {
        g.point_h / g.img_h
    } else {
        1.0
    };
    let mut px = g.origin_x + x * sx;
    let mut py = g.origin_y + y * sy;
    px = px.clamp(g.origin_x, g.origin_x + g.point_w - 1.0);
    py = py.clamp(g.origin_y, g.origin_y + g.point_h - 1.0);
    Some(CGPoint::new(px, py))
}

fn ok_action(action: &str, detail: String) -> Value {
    json!({ "ok": true, "action": action, "detail": detail })
}
fn soft_fail(action: &str, msg: &str) -> Value {
    json!({ "ok": false, "action": action, "kind": "computer_use", "message": msg })
}

/// Guard shared by every action tool: Accessibility must be granted.
fn guard(action: &str) -> Result<(), Value> {
    if !check_permission(false) {
        return Err(soft_fail(action, PERM_MSG));
    }
    Ok(())
}

fn button_for(name: &str) -> CGMouseButton {
    match name {
        "right" => CGMouseButton::Right,
        "middle" | "center" => CGMouseButton::Center,
        _ => CGMouseButton::Left,
    }
}
fn down_up(button: &str) -> (CGEventType, CGEventType) {
    match button {
        "right" => (CGEventType::RightMouseDown, CGEventType::RightMouseUp),
        "middle" | "center" => (CGEventType::OtherMouseDown, CGEventType::OtherMouseUp),
        _ => (CGEventType::LeftMouseDown, CGEventType::LeftMouseUp),
    }
}

pub fn move_to(x: f64, y: f64) -> Value {
    if let Err(v) = guard("cu_move") {
        return v;
    }
    let Some(pt) = map_point(x, y) else {
        return soft_fail("cu_move", NO_SHOT_MSG);
    };
    if let Some(msg) = pointer_refusal(&[pt], &[pt]) {
        return soft_fail("cu_move", &msg);
    }
    let Ok(src) = source() else {
        return soft_fail("cu_move", "failed to create event source");
    };
    if let Ok(ev) = CGEvent::new_mouse_event(src, CGEventType::MouseMoved, pt, CGMouseButton::Left)
    {
        ev.post(CGEventTapLocation::HID);
        ok_action("cu_move", format!("moved to ({:.0},{:.0})", pt.x, pt.y))
    } else {
        soft_fail("cu_move", "failed to create mouse-move event")
    }
}

pub fn click(x: f64, y: f64, button: &str, count: u32) -> Value {
    if let Err(v) = guard("cu_click") {
        return v;
    }
    let Some(pt) = map_point(x, y) else {
        return soft_fail("cu_click", NO_SHOT_MSG);
    };
    if let Some(msg) = pointer_refusal(&[pt], &[pt]) {
        return soft_fail("cu_click", &msg);
    }
    let Ok(src) = source() else {
        return soft_fail("cu_click", "failed to create event source");
    };
    let cgbtn = button_for(button);
    let (down, up) = down_up(button);
    let n = count.clamp(1, 3);
    for i in 1..=n {
        let Ok(ev_down) = CGEvent::new_mouse_event(src.clone(), down, pt, cgbtn) else {
            return soft_fail("cu_click", "failed to create mouse-down event");
        };
        // kCGMouseEventClickState — lets macOS recognise multi-clicks.
        ev_down.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, i as i64);
        ev_down.post(CGEventTapLocation::HID);
        let Ok(ev_up) = CGEvent::new_mouse_event(src.clone(), up, pt, cgbtn) else {
            return soft_fail("cu_click", "failed to create mouse-up event");
        };
        ev_up.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, i as i64);
        ev_up.post(CGEventTapLocation::HID);
    }
    ok_action(
        "cu_click",
        format!("{button} click x{n} at ({:.0},{:.0})", pt.x, pt.y),
    )
}

pub fn drag(x1: f64, y1: f64, x2: f64, y2: f64) -> Value {
    if let Err(v) = guard("cu_drag") {
        return v;
    }
    let (Some(start), Some(end)) = (map_point(x1, y1), map_point(x2, y2)) else {
        return soft_fail("cu_drag", NO_SHOT_MSG);
    };
    if let Some(msg) = pointer_refusal(&drag_points(start, end), &[start, end]) {
        return soft_fail("cu_drag", &msg);
    }
    let Ok(src) = source() else {
        return soft_fail("cu_drag", "failed to create event source");
    };
    let btn = CGMouseButton::Left;
    let make = |t: CGEventType, p: CGPoint| CGEvent::new_mouse_event(src.clone(), t, p, btn);
    let Ok(down) = make(CGEventType::LeftMouseDown, start) else {
        return soft_fail("cu_drag", "failed to create drag-down event");
    };
    down.post(CGEventTapLocation::HID);
    for p in drag_path(start, end) {
        if let Ok(ev) = make(CGEventType::LeftMouseDragged, p) {
            ev.post(CGEventTapLocation::HID);
        }
    }
    if let Ok(up) = make(CGEventType::LeftMouseUp, end) {
        up.post(CGEventTapLocation::HID);
    }
    ok_action(
        "cu_drag",
        format!(
            "dragged ({:.0},{:.0})→({:.0},{:.0})",
            start.x, start.y, end.x, end.y
        ),
    )
}

pub fn scroll(x: f64, y: f64, dx: i32, dy: i32) -> Value {
    if let Err(v) = guard("cu_scroll") {
        return v;
    }
    let Some(pt) = map_point(x, y) else {
        return soft_fail("cu_scroll", NO_SHOT_MSG);
    };
    if let Some(msg) = pointer_refusal(&[pt], &[pt]) {
        return soft_fail("cu_scroll", &msg);
    }
    let Ok(src) = source() else {
        return soft_fail("cu_scroll", "failed to create event source");
    };
    // Position the pointer first so the scroll lands on the intended region.
    if let Ok(mv) = CGEvent::new_mouse_event(
        src.clone(),
        CGEventType::MouseMoved,
        pt,
        CGMouseButton::Left,
    ) {
        mv.post(CGEventTapLocation::HID);
    }
    // wheel1 = vertical (positive = up), wheel2 = horizontal.
    match CGEvent::new_scroll_event(src, ScrollEventUnit::LINE, 2, dy, dx, 0) {
        Ok(ev) => {
            ev.post(CGEventTapLocation::HID);
            ok_action("cu_scroll", format!("scrolled dx={dx} dy={dy}"))
        }
        Err(_) => soft_fail("cu_scroll", "failed to create scroll event"),
    }
}

/// Type `text` into app `target` (the app the approval named), which is
/// brought to the front first; the events go to that process only.
pub fn type_text(text: &str, target: i32, bring_front: impl FnOnce(i32)) -> Value {
    if let Err(v) = guard("cu_type") {
        return v;
    }
    if let Err(msg) = ready_for_keys(target, bring_front) {
        return soft_fail("cu_type", &msg);
    }
    let Ok(src) = source() else {
        return soft_fail("cu_type", "failed to create event source");
    };
    // CGEventKeyboardSetUnicodeString is bounded per event; chunk so long
    // strings type reliably. Each chunk posts as keydown+keyup carrying the
    // unicode payload (keycode 0 is a placeholder the unicode string overrides).
    let chars: Vec<char> = text.chars().collect();
    for chunk in chars.chunks(16) {
        let s: String = chunk.iter().collect();
        if let Ok(down) = CGEvent::new_keyboard_event(src.clone(), 0, true) {
            down.set_string(&s);
            down.post_to_pid(target);
        }
        if let Ok(up) = CGEvent::new_keyboard_event(src.clone(), 0, false) {
            up.set_string(&s);
            up.post_to_pid(target);
        }
    }
    ok_action("cu_type", format!("typed {} chars", chars.len()))
}

/// Map a key name (case-insensitive) to a US-layout virtual keycode.
fn keycode_for(name: &str) -> Option<u16> {
    let n = name.to_ascii_lowercase();
    let code = match n.as_str() {
        "return" | "enter" => 0x24,
        "tab" => 0x30,
        "space" | "spacebar" => 0x31,
        "delete" | "backspace" => 0x33,
        "escape" | "esc" => 0x35,
        "forwarddelete" | "del" => 0x75,
        "left" | "arrowleft" => 0x7B,
        "right" | "arrowright" => 0x7C,
        "down" | "arrowdown" => 0x7D,
        "up" | "arrowup" => 0x7E,
        "home" => 0x73,
        "end" => 0x77,
        "pageup" => 0x74,
        "pagedown" => 0x79,
        "f1" => 0x7A,
        "f2" => 0x78,
        "f3" => 0x63,
        "f4" => 0x76,
        "f5" => 0x60,
        "f6" => 0x61,
        "f7" => 0x62,
        "f8" => 0x64,
        "f9" => 0x65,
        "f10" => 0x6D,
        "f11" => 0x67,
        "f12" => 0x6F,
        "a" => 0x00,
        "s" => 0x01,
        "d" => 0x02,
        "f" => 0x03,
        "h" => 0x04,
        "g" => 0x05,
        "z" => 0x06,
        "x" => 0x07,
        "c" => 0x08,
        "v" => 0x09,
        "b" => 0x0B,
        "q" => 0x0C,
        "w" => 0x0D,
        "e" => 0x0E,
        "r" => 0x0F,
        "y" => 0x10,
        "t" => 0x11,
        "o" => 0x1F,
        "u" => 0x20,
        "i" => 0x22,
        "p" => 0x23,
        "l" => 0x25,
        "j" => 0x26,
        "k" => 0x28,
        "n" => 0x2D,
        "m" => 0x2E,
        "1" => 0x12,
        "2" => 0x13,
        "3" => 0x14,
        "4" => 0x15,
        "5" => 0x17,
        "6" => 0x16,
        "7" => 0x1A,
        "8" => 0x1C,
        "9" => 0x19,
        "0" => 0x1D,
        "-" | "minus" => 0x1B,
        "=" | "equal" => 0x18,
        "," | "comma" => 0x2B,
        "." | "period" => 0x2F,
        "/" | "slash" => 0x2C,
        ";" | "semicolon" => 0x29,
        "'" | "quote" => 0x27,
        "[" => 0x21,
        "]" => 0x1E,
        "\\" | "backslash" => 0x2A,
        "`" | "grave" => 0x32,
        _ => return None,
    };
    Some(code)
}

fn modifier_flag(name: &str) -> Option<CGEventFlags> {
    match name.to_ascii_lowercase().as_str() {
        "cmd" | "command" | "meta" | "super" | "win" => Some(CGEventFlags::CGEventFlagCommand),
        "shift" => Some(CGEventFlags::CGEventFlagShift),
        "ctrl" | "control" => Some(CGEventFlags::CGEventFlagControl),
        "opt" | "option" | "alt" => Some(CGEventFlags::CGEventFlagAlternate),
        "fn" | "function" => Some(CGEventFlags::CGEventFlagSecondaryFn),
        _ => None,
    }
}

/// Press a key combo like "cmd+c", "cmd+shift+t", "Return", "Escape" in app
/// `target` (brought to the front first; the events go to that process only,
/// so system-wide shortcuts do not fire). The last `+`-separated token is the
/// key; the rest are modifiers.
pub fn key(combo: &str, target: i32, bring_front: impl FnOnce(i32)) -> Value {
    if let Err(v) = guard("cu_key") {
        return v;
    }
    let parts: Vec<&str> = combo
        .split('+')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let Some((key_name, mods)) = parts.split_last() else {
        return soft_fail("cu_key", "empty key combo");
    };
    let Some(code) = keycode_for(key_name) else {
        return soft_fail("cu_key", &format!("unknown key: {key_name}"));
    };
    let mut flags = CGEventFlags::empty();
    for m in mods {
        match modifier_flag(m) {
            Some(f) => flags |= f,
            None => return soft_fail("cu_key", &format!("unknown modifier: {m}")),
        }
    }
    if let Err(msg) = ready_for_keys(target, bring_front) {
        return soft_fail("cu_key", &msg);
    }
    let Ok(src) = source() else {
        return soft_fail("cu_key", "failed to create event source");
    };
    if let Ok(down) = CGEvent::new_keyboard_event(src.clone(), code, true) {
        down.set_flags(flags);
        down.post_to_pid(target);
    }
    if let Ok(up) = CGEvent::new_keyboard_event(src, code, false) {
        up.set_flags(flags);
        up.post_to_pid(target);
    }
    ok_action("cu_key", format!("pressed {combo}"))
}

/// Current cursor location, reported in BOTH display points and (when a
/// screenshot mapping exists) the image-pixel space the model reasons in.
pub fn cursor_position() -> Value {
    let Ok(src) = source() else {
        return soft_fail("cu_cursor_position", "failed to create event source");
    };
    let Ok(ev) = CGEvent::new(src) else {
        return soft_fail("cu_cursor_position", "failed to read cursor");
    };
    let p = ev.location();
    let img = (*LAST_SHOT.lock()).map(|g| {
        let sx = if g.point_w > 0.0 {
            g.img_w / g.point_w
        } else {
            1.0
        };
        let sy = if g.point_h > 0.0 {
            g.img_h / g.point_h
        } else {
            1.0
        };
        ((p.x - g.origin_x) * sx, (p.y - g.origin_y) * sy)
    });
    json!({
        "ok": true,
        "point": { "x": p.x as i64, "y": p.y as i64 },
        "image": img.map(|(x, y)| json!({ "x": x as i64, "y": y as i64 })),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shot_dir_is_owner_only_and_removed_on_drop() {
        use std::os::unix::fs::PermissionsExt;
        let d = PrivateShotDir::create().unwrap();
        let path = d.0.clone();
        std::fs::write(path.join("screen.png"), b"x").unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        drop(d);
        assert!(!path.exists());
    }

    #[test]
    fn png_dimensions_reads_ihdr() {
        // 8-byte sig + IHDR length + "IHDR" + 4x4 dims (rest irrelevant).
        let mut b = b"\x89PNG\r\n\x1a\n".to_vec();
        b.extend_from_slice(&[0, 0, 0, 13]); // IHDR length
        b.extend_from_slice(b"IHDR");
        b.extend_from_slice(&100u32.to_be_bytes()); // width
        b.extend_from_slice(&50u32.to_be_bytes()); // height
        b.extend_from_slice(&[0u8; 8]);
        assert_eq!(png_dimensions(&b), Some((100, 50)));
    }

    #[test]
    fn png_dimensions_rejects_non_png() {
        assert_eq!(png_dimensions(b"not a png at all really"), None);
        assert_eq!(png_dimensions(&[]), None);
    }

    #[test]
    fn keycode_known_keys() {
        assert_eq!(keycode_for("Return"), Some(0x24));
        assert_eq!(keycode_for("c"), Some(0x08));
        assert_eq!(keycode_for("ESC"), Some(0x35));
        assert_eq!(keycode_for("nonsense"), None);
    }

    fn win(pid: i32, layer: i64, x: f64, y: f64, w: f64, h: f64) -> ScreenWindow {
        ScreenWindow {
            pid,
            layer,
            bounds: CGRect::new(
                &CGPoint::new(x, y),
                &core_graphics::geometry::CGSize::new(w, h),
            ),
            alpha: 1.0,
            owner: format!("p{pid}"),
        }
    }

    fn named(owner: &str, mut w: ScreenWindow) -> ScreenWindow {
        w.owner = owner.to_string();
        w
    }

    fn clear(mut w: ScreenWindow) -> ScreenWindow {
        w.alpha = 0.0;
        w
    }

    #[test]
    fn a_click_is_named_for_the_window_it_reaches_not_an_overlay() {
        let p = CGPoint::new(400.0, 300.0);
        let wins = [
            win(1, 2_147_483_646, 0.0, 0.0, 1728.0, 1117.0), // display shield
            win(2, 2_147_483_630, 390.0, 290.0, 32.0, 32.0), // cursor
            clear(win(3, 2000, 0.0, 0.0, 1728.0, 1117.0)),   // transparent overlay
            clear(win(4, 8, 398.0, 298.0, 4.0, 4.0)),        // transparent helper
            win(5, 3, 900.0, 0.0, 200.0, 200.0),             // floating, elsewhere
            win(6, 0, 100.0, 100.0, 800.0, 600.0),           // the app under it
            win(7, 0, 0.0, 0.0, 1728.0, 1117.0),
        ];
        assert_eq!(front_window_at(&wins, p).map(|w| w.pid), Some(6));
        // A drawn menu, panel, screen saver or lock screen in front takes it.
        for layer in [101, 3, 1000, 2000] {
            let front = [win(8, layer, 350.0, 250.0, 200.0, 300.0), wins[5].clone()];
            assert_eq!(front_window_at(&front, p).map(|w| w.pid), Some(8));
        }
        // Nothing drawn there: the desktop.
        assert!(front_window_at(&wins[..5], CGPoint::new(10.0, 1100.0)).is_none());
    }

    #[test]
    fn a_drawn_macos_consent_prompt_is_found_by_bundle_or_process_name() {
        let bundle = |pid: i32| match pid {
            20 => Some("com.apple.SecurityAgent".to_string()),
            21 => Some("com.apple.tcc.AuthorizationPromptService".to_string()),
            30 => Some("com.apple.CaptiveNetworkAssistant".to_string()),
            _ => Some(format!("com.example.p{pid}")),
        };
        let apps = [
            win(9, 0, 0.0, 0.0, 800.0, 600.0),
            win(10, 25, 0.0, 0.0, 30.0, 22.0),
        ];
        assert!(consent_window(&apps, bundle).is_none());
        for prompt in [
            win(20, 1000, 700.0, 200.0, 260.0, 370.0),
            win(21, 0, 600.0, 280.0, 420.0, 160.0),
            named(
                "UserNotificationCenter",
                win(22, 8, 600.0, 280.0, 420.0, 160.0),
            ),
            named(
                "universalAccessAuthWarn",
                win(23, 0, 600.0, 280.0, 420.0, 160.0),
            ),
            named("coreautha", win(24, 0, 600.0, 280.0, 420.0, 160.0)),
            named(
                "CoreServicesUIAgent",
                win(25, 3, 600.0, 280.0, 420.0, 160.0),
            ),
            named("IOUIAgent", win(26, 0, 600.0, 280.0, 420.0, 160.0)),
            named("BluetoothUIServer", win(27, 0, 600.0, 280.0, 420.0, 160.0)),
            named("OBEXAgent", win(28, 0, 600.0, 280.0, 420.0, 160.0)),
            named("WiFiAgent", win(29, 0, 600.0, 280.0, 420.0, 160.0)),
            win(30, 0, 600.0, 280.0, 700.0, 500.0),
        ] {
            let mut wins = apps.to_vec();
            wins.insert(1, prompt.clone());
            assert_eq!(
                consent_window(&wins, bundle).map(|w| w.pid),
                Some(prompt.pid),
                "{}",
                prompt.owner
            );
            assert!(consent_msg(&prompt).contains(&prompt.owner));
        }
        // A consent process's invisible helper window is not a prompt.
        let idle = [
            clear(named(
                "UserNotificationCenter",
                win(22, 8, 862.0, 353.0, 4.0, 4.0),
            )),
            named("SecurityAgent", win(20, 0, 0.0, 0.0, 1.0, 1.0)),
            apps[0].clone(),
        ];
        assert!(consent_window(&idle, bundle).is_none());
    }

    #[test]
    fn a_drag_is_checked_at_its_press_and_every_step_to_its_end() {
        let start = CGPoint::new(0.0, 0.0);
        let end = CGPoint::new(120.0, 240.0);
        let pts = drag_points(start, end);
        assert_eq!(pts.len(), 13);
        assert_eq!((pts[0].x, pts[0].y), (0.0, 0.0));
        assert_eq!((pts[12].x, pts[12].y), (120.0, 240.0));
        let xy = |v: &[CGPoint]| v.iter().map(|p| (p.x, p.y)).collect::<Vec<_>>();
        assert_eq!(xy(&pts[1..]), xy(&drag_path(start, end)));
        // A window between the two ends lies on the checked path.
        let own = 7;
        let wins = [win(own, 0, 55.0, 115.0, 10.0, 10.0)];
        assert!(!on_own_window(&wins, own, start) && !on_own_window(&wins, own, end));
        assert!(pts.iter().any(|p| on_own_window(&wins, own, *p)));
    }

    #[test]
    fn a_point_on_any_own_window_is_refused_whatever_is_in_front() {
        let own = 7;
        // Front to back: another app's window over part of ours, then ours.
        let wins = [
            win(9, 0, 0.0, 0.0, 300.0, 300.0),
            win(own, 0, 100.0, 100.0, 400.0, 400.0),
            win(own, 25, 1000.0, 0.0, 30.0, 22.0),
        ];
        assert!(on_own_window(&wins, own, CGPoint::new(150.0, 150.0)));
        assert!(on_own_window(&wins, own, CGPoint::new(450.0, 450.0)));
        assert!(on_own_window(&wins, own, CGPoint::new(1010.0, 10.0)));
        // Off every own window: the other app's area, and empty desktop.
        assert!(!on_own_window(&wins, own, CGPoint::new(50.0, 50.0)));
        assert!(!on_own_window(&wins, own, CGPoint::new(800.0, 800.0)));
        // The edge just past a window is outside it.
        assert!(!on_own_window(&wins, own, CGPoint::new(500.0, 200.0)));
    }

    fn at(pid: i32) -> Option<Hit> {
        Some(Hit {
            pid,
            status_icon: false,
        })
    }

    fn icon_of(pid: i32) -> Option<Hit> {
        Some(Hit {
            pid,
            status_icon: true,
        })
    }

    #[test]
    fn the_menu_bar_app_menus_are_refused_but_other_apps_status_icons_are_not() {
        let own = 7;
        let other = 9;
        let bar = named(
            "Window Server",
            win(422, MENU_BAR_LAYER, 0.0, 0.0, 1728.0, 33.0),
        );
        let wins = [
            win(3, STATUS_ITEM_LAYER, 1500.0, 0.0, 30.0, 33.0), // another app's status icon
            bar.clone(),
            win(other, 0, 0.0, 33.0, 1728.0, 1000.0),
        ];
        let title = CGPoint::new(60.0, 10.0);
        let status = CGPoint::new(1510.0, 10.0);
        let window = CGPoint::new(400.0, 400.0);
        // Its menus are Froglips' once an approval is answered, so the bar is
        // refused whatever accessibility reports there now, or when it cannot say.
        for hit in [at(own), at(other), None, icon_of(own)] {
            assert!(on_menu_bar(&wins, own, title, hit), "{hit:?}");
            assert_eq!(
                landing_refusal(&wins, own, title, hit),
                Some(MENU_BAR_MSG),
                "{hit:?}"
            );
        }
        // Another app's status icon, listed as its own window or reported by
        // accessibility inside the bar, belongs to that app.
        assert!(!on_menu_bar(&wins, own, status, None));
        assert_eq!(landing_refusal(&wins, own, status, at(3)), None);
        let drawn_in_bar = CGPoint::new(1300.0, 10.0);
        assert_eq!(landing_refusal(&wins, own, drawn_in_bar, icon_of(3)), None);
        assert_eq!(
            landing_refusal(&wins, own, drawn_in_bar, at(3)),
            Some(MENU_BAR_MSG)
        );
        // Below the bar: the app whose window is there.
        assert!(!on_menu_bar(&wins, own, window, None));
        assert_eq!(landing_refusal(&wins, own, window, at(other)), None);
        assert_eq!(landing_refusal(&wins, own, window, None), None);
        // An overlay drawn over the bar does not make it usable.
        let covered = [win(5, 1000, 0.0, 0.0, 200.0, 200.0), bar.clone()];
        assert!(on_menu_bar(&covered, own, title, None));
        // No menu bar on screen (hidden): accessibility decides.
        let hidden = [win(other, 0, 0.0, 0.0, 1728.0, 1117.0)];
        assert!(!on_menu_bar(&hidden, own, title, None));
        assert_eq!(landing_refusal(&hidden, own, title, at(other)), None);
        assert_eq!(
            landing_refusal(&hidden, own, title, at(own)),
            Some(ON_FROGLIPS_ITEM_MSG)
        );
    }

    #[test]
    fn a_point_accessibility_reports_as_froglips_is_refused_off_its_windows() {
        let own = 7;
        let wins = [win(9, 0, 0.0, 0.0, 1728.0, 1117.0)];
        let p = CGPoint::new(400.0, 400.0);
        assert!(!on_own_window(&wins, own, p));
        for hit in [at(own), icon_of(own)] {
            assert_eq!(
                landing_refusal(&wins, own, p, hit),
                Some(ON_FROGLIPS_ITEM_MSG)
            );
        }
        assert_eq!(landing_refusal(&wins, own, p, at(9)), None);
        assert_eq!(landing_refusal(&wins, own, p, None), None);
    }

    #[test]
    fn typing_goes_to_the_front_normal_window_that_is_not_our_own() {
        let own = 7;
        let wins = [
            win(3, 25, 0.0, 0.0, 1440.0, 24.0), // menu bar item
            win(own, 0, 0.0, 0.0, 800.0, 600.0),
            win(5, 0, 0.0, 0.0, 1.0, 1.0), // invisible helper window
            clear(win(6, 0, 0.0, 0.0, 1440.0, 900.0)), // transparent overlay
            win(9, 0, 200.0, 200.0, 600.0, 400.0),
            win(11, 0, 0.0, 0.0, 900.0, 700.0),
        ];
        assert_eq!(input_window(&wins, own).map(|w| w.pid), Some(9));
        // Only our own windows on screen: nothing to type into.
        let ours = [win(own, 0, 0.0, 0.0, 800.0, 600.0)];
        assert!(input_window(&ours, own).is_none());
    }

    #[test]
    fn keys_are_never_sent_to_this_process() {
        let r = ready_for_keys(own_pid(), |_| panic!("must not activate"));
        assert_eq!(r, Err(OWN_TARGET_MSG.to_string()));
        assert!(ready_for_keys(0, |_| panic!("must not activate")).is_err());
        assert!(ready_for_keys(-1, |_| panic!("must not activate")).is_err());
    }

    #[test]
    fn modifier_aliases() {
        assert!(modifier_flag("cmd").is_some());
        assert!(modifier_flag("Command").is_some());
        assert!(modifier_flag("option").is_some());
        assert!(modifier_flag("bogus").is_none());
    }
}
