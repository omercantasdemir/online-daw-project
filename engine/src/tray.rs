//! Tray icon for `serve`: the engine keeps running in the notification area with a small menu
//! (open the DAW, pairing code / status page, quit). Windows only for now.
//!
//! Started by `daw-engine serve --tray`, or by starting `daw-engine.exe` with no arguments
//! (double-click): then the console window it was given is closed and only the tray icon stays.
//
// QUESTION: macOS and Linux have no tray yet. macOS needs the tray on the main thread inside an
// AppKit run loop and Linux a GTK loop (plus GTK/appindicator packages to build), so both would
// change how the engine starts. Worth doing, or is the browser page enough there?

use crate::server::ServeOptions;
use anyhow::Result;

/// A 32×32 RGBA icon: three level bars on a dark rounded square.
pub fn icon_rgba(size: u32) -> Vec<u8> {
    let n = size as usize;
    let mut px = vec![0u8; n * n * 4];
    let s = size as f32;
    let r = s * 0.22; // corner radius
    let bars = [(0.24, 0.55), (0.44, 0.80), (0.64, 0.40)]; // (left edge, height) as parts of the size
    for y in 0..n {
        for x in 0..n {
            let (fx, fy) = (x as f32 + 0.5, y as f32 + 0.5);
            // distance outside the rounded square
            let dx = (r - fx).max(fx - (s - r)).max(0.0);
            let dy = (r - fy).max(fy - (s - r)).max(0.0);
            let cover = (r + 0.5 - (dx * dx + dy * dy).sqrt()).clamp(0.0, 1.0);
            if cover == 0.0 {
                continue;
            }
            let mut c = [0x1d, 0x21, 0x29];
            for (left, h) in bars {
                let (x0, x1) = (s * left, s * (left + 0.13));
                let (y0, y1) = (s * (0.84 - h * 0.68), s * 0.84);
                if fx >= x0 && fx < x1 && fy >= y0 && fy < y1 {
                    c = [0x4f, 0xd1, 0xc5];
                }
            }
            let i = (y * n + x) * 4;
            px[i..i + 3].copy_from_slice(&c);
            px[i + 3] = (cover * 255.0) as u8;
        }
    }
    px
}

#[cfg(windows)]
pub fn run(opts: ServeOptions) -> Result<()> {
    use crate::server::{UI_URL, open_in_browser, serve_on};
    use anyhow::anyhow;
    use std::time::Duration;
    use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tray_icon::{Icon, MouseButton, TrayIconBuilder, TrayIconEvent};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, MSG, PM_REMOVE, PeekMessageW, TranslateMessage,
    };

    // Bind first, so "port in use" shows up before there's an icon.
    let listener = std::net::TcpListener::bind(("127.0.0.1", opts.port))?;
    let page = format!("http://127.0.0.1:{}/", opts.port);
    let (stop_tx, stop_rx) = std::sync::mpsc::channel();
    let server = std::thread::Builder::new()
        .name("daw-engine".into())
        .spawn(move || serve_on(listener, opts, Some(stop_rx)))?;
    let finish = |h: std::thread::JoinHandle<Result<()>>| {
        h.join()
            .map_err(|_| anyhow!("the engine thread stopped unexpectedly"))?
    };

    let menu = Menu::new();
    let open_ui = MenuItem::new("Open the DAW", true, None);
    let open_page = MenuItem::new("Pairing code and status", true, None);
    let quit = MenuItem::new("Quit", true, None);
    menu.append_items(&[
        &open_ui,
        &open_page,
        &PredefinedMenuItem::separator(),
        &quit,
    ])?;
    let _tray = TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_tooltip("DAW engine")
        .with_icon(Icon::from_rgba(icon_rgba(32), 32, 32)?)
        .build()?;

    // The tray's window lives on this thread, so this thread pumps its messages.
    let mut msg: MSG = unsafe { std::mem::zeroed() };
    loop {
        // SAFETY: plain Win32 message pump for windows created on this thread.
        unsafe {
            while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        while let Ok(e) = MenuEvent::receiver().try_recv() {
            if e.id == *open_ui.id() {
                open_in_browser(UI_URL);
            } else if e.id == *open_page.id() {
                open_in_browser(&page);
            } else if e.id == *quit.id() {
                let _ = stop_tx.send(());
                return finish(server);
            }
        }
        while let Ok(e) = TrayIconEvent::receiver().try_recv() {
            if let TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = e
            {
                open_in_browser(UI_URL);
            }
        }
        if server.is_finished() {
            return finish(server);
        }
        std::thread::sleep(Duration::from_millis(30));
    }
}

#[cfg(not(windows))]
pub fn run(_opts: ServeOptions) -> Result<()> {
    anyhow::bail!("the tray icon is Windows-only for now; use `serve --open`")
}

/// Started with no arguments (double-clicked): drop the console window Windows opened just for
/// us, run with the tray, and show a startup error in a message box since there's no console.
#[cfg(windows)]
pub fn run_double_clicked(opts: ServeOptions) -> Result<()> {
    use windows_sys::Win32::System::Console::{FreeConsole, GetConsoleProcessList};
    use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
    let mut ids = [0u32; 4];
    // SAFETY: plain Win32 calls; the buffer is large enough to tell 1 from more.
    let own_console = unsafe { GetConsoleProcessList(ids.as_mut_ptr(), ids.len() as u32) } == 1;
    if own_console {
        unsafe { FreeConsole() };
    }
    let r = run(opts);
    if let (Err(e), true) = (&r, own_console) {
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let (text, title) = (wide(&format!("{e:#}")), wide("DAW engine"));
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                MB_OK | MB_ICONERROR,
            )
        };
    }
    r
}

#[cfg(test)]
mod tests {
    #[test]
    fn icon_has_bars_and_round_corners() {
        let px = super::icon_rgba(32);
        assert_eq!(px.len(), 32 * 32 * 4);
        assert_eq!(px[3], 0, "corner is transparent");
        let at = |x: usize, y: usize| &px[(y * 32 + x) * 4..(y * 32 + x) * 4 + 4];
        assert_eq!(at(16, 2), &[0x1d, 0x21, 0x29, 255]);
        assert_eq!(at(16, 20)[..3], [0x4f, 0xd1, 0xc5], "middle bar");
    }
}
