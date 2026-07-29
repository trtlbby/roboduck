// Robo Duck - Tauri backend
//
// Responsibilities kept intentionally small:
//   - Show a tray icon
//   - Left click on tray icon: toggle the duck window (show centered / hide)
//   - Right click on tray icon: ask the frontend to retry mic permission
//     (used when the duck is stuck in the "denied" / teary-eyed state)
//   - Auto-allow the WebView2 microphone permission (see allow_microphone)
//   - Emit duck-shown / duck-hidden so the frontend can hold the mic open
//     only while the duck is actually on screen
//
// Everything else (state machine, VAD, feed gesture, animations, sounds)
// lives in the frontend (src/duck.js) since it needs direct access to
// getUserMedia and the DOM/canvas for animation.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WindowEvent,
};

// WebView2 asks the host application what to do with a permission request.
// If nothing handles it, WebView2 falls back to its own prompt UI, which is
// drawn inside the webview viewport - and the duck window is hidden at
// startup, undecorated and 220x220, so that prompt is effectively
// invisible and unanswerable. Granting the mic explicitly here keeps the
// behaviour deterministic across fresh installs.
//
// Note the OS-level toggle still applies: Settings > Privacy & security >
// Microphone > "Let desktop apps access your microphone" can still deny
// this, in which case getUserMedia() rejects and the duck shows its
// teary-eyed "denied" state.
#[cfg(target_os = "windows")]
fn allow_microphone(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::PermissionRequestedEventHandler;

    let _ = window.with_webview(|webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };

        let mut token = 0i64;
        let _ = core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else { return Ok(()) };

                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                }

                Ok(())
            })),
            &mut token,
        );
    });
}

fn show_duck(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("duck") {
        let _ = window.center();
        let _ = window.show();
        let _ = window.set_focus();
        // The frontend opens the mic on this signal rather than at boot.
        let _ = app.emit("duck-shown", ());
    }
}

fn hide_duck(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("duck") {
        let _ = window.hide();
        // ...and releases it on this one, so the OS mic indicator does not
        // stay lit while the duck is off screen.
        let _ = app.emit("duck-hidden", ());
    }
}

fn toggle_duck_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("duck") {
        if window.is_visible().unwrap_or(false) {
            hide_duck(app);
        } else {
            show_duck(app);
        }
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();

            #[cfg(target_os = "windows")]
            if let Some(window) = app.get_webview_window("duck") {
                allow_microphone(&window);
            }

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
                                        show_duck(&handle);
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
                hide_duck(window.app_handle());
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running robo duck");
}
