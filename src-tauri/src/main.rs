// Robo Duck - Tauri backend
//
// Responsibilities kept intentionally small:
//   - Show a tray icon
//   - Left click on tray icon: toggle the duck window (show centered / hide)
//   - Right click on tray icon: ask the frontend to retry the mic, or to
//     reopen its consent card (used when the duck is stuck crying)
//   - Suppress WebView2's own microphone prompt (see allow_microphone)
//   - Open the Windows microphone privacy page on request
//   - Emit duck-shown / duck-hidden so the frontend can hold the mic open
//     only while the duck is actually on screen
//   - Keep the app to a single instance, so there is never a second tray
//     icon or a second duck
//
// Everything else (state machine, VAD, feed gesture, animations, sounds)
// lives in the frontend (src/duck.js) since it needs direct access to
// getUserMedia and the DOM/canvas for animation.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WindowEvent,
};

// This is *not* where consent is decided - the duck asks for itself, with
// its own card, before the frontend ever calls getUserMedia (see the
// consent flow in src/duck.js). This handler exists purely to stop a
// second, unusable prompt appearing behind the first.
//
// WebView2 asks the host application what to do with a permission request.
// If nothing handles it, WebView2 falls back to its own prompt UI, which is
// drawn inside the webview viewport - and the duck window is undecorated,
// transparent and 220x220, so that prompt is effectively invisible and
// unanswerable. By the time it would fire, the user has already answered
// the question in a card they could actually read.
//
// Note the OS-level toggle still applies: Settings > Privacy & security >
// Microphone > "Let desktop apps access your microphone" can still deny
// this, in which case getUserMedia() rejects with NotAllowedError and the
// duck offers to open that settings page (see open_mic_settings).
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

// getUserMedia rejecting with NotAllowedError on Windows almost always
// means the global "Let desktop apps access your microphone" switch is
// off - a setting buried deep enough that telling the user its name is
// not much help. The duck offers a button that goes straight there.
//
// Launched through cmd's `start` because ms-settings: is a URI protocol,
// not an executable. CREATE_NO_WINDOW keeps cmd from flashing a console
// on screen, which the release build (windows_subsystem = "windows")
// would otherwise show.
#[tauri::command]
fn open_mic_settings() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        std::process::Command::new("cmd")
            // The empty string is `start`'s title argument. Without it,
            // start treats the URI as the title and opens nothing.
            .args(["/C", "start", "", "ms-settings:privacy-microphone"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| e.to_string())?;

        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    Err("microphone settings are only reachable on Windows".into())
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
        // Must be registered before anything else: a second launch (double
        // -clicked shortcut, or the installer's "run now") should summon
        // the duck that already exists rather than add a second tray icon
        // and a second window fighting over the microphone.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_duck(app);
        }))
        .invoke_handler(tauri::generate_handler![open_mic_settings])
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
                                // so the retry or the consent card is
                                // actually visible. The frontend decides
                                // which of the two this means, based on
                                // whether the mic was declined or failed.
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
