// Robo Duck - Tauri backend
//
// Responsibilities kept intentionally small:
//   - Show a tray icon
//   - Left click on tray icon: toggle the duck window (show centered / hide)
//   - Right click on tray icon: ask the frontend to retry mic permission
//     (used when the duck is stuck in the "denied" / teary-eyed state)
//
// Everything else (state machine, VAD, feed gesture, animations, sounds)
// lives in the frontend (src/duck.js) since it needs direct access to
// getUserMedia and the DOM/canvas for animation.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WindowEvent,
};

fn toggle_duck_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("duck") {
        let is_visible = window.is_visible().unwrap_or(false);
        if is_visible {
            let _ = window.hide();
        } else {
            let _ = window.center();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().cloned().unwrap())
                .on_tray_icon_event(move |_tray, event| {
                    if let TrayIconEvent::Click {
                        button,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        match button {
                            MouseButton::Left => {
                                toggle_duck_window(&handle);
                            }
                            MouseButton::Right => {
                                // Duck may be hidden (e.g. auto-hidden after
                                // feeding, or never summoned yet) - show it
                                // so the retry animation/prompt is visible.
                                if let Some(window) = handle.get_webview_window("duck") {
                                    if !window.is_visible().unwrap_or(false) {
                                        let _ = window.center();
                                        let _ = window.show();
                                        let _ = window.set_focus();
                                    }
                                }
                                let _ = handle.emit("retry-mic-permission", ());
                            }
                            _ => {}
                        }
                    }
                })
                .build(app)?;

            // Duck window starts hidden (visible: false in tauri.conf.json).
            // It only appears once the user clicks the tray icon.
            Ok(())
        })
        // Hide (not quit) when the window's close button would normally
        // fire - the duck is dismissed to tray, not closed. Since we ship
        // with no native decorations this mostly guards against
        // OS-level close shortcuts (e.g. Alt+F4) reaching the window.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running robo duck");
}
