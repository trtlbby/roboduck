// The one thing the duck needs to remember between runs: whether you have
// said it may listen.
//
// localStorage is scoped to the app's origin (http://tauri.localhost) and
// lives in the WebView2 user-data folder under %LOCALAPPDATA%, so it
// survives restarts on its own - no plugin, no IPC command, and no extra
// entry in src-tauri/capabilities/default.json.

const MIC_CONSENT_KEY = "roboduck.micConsent";

export const MIC_CONSENT_GRANTED = "granted";
export const MIC_CONSENT_DECLINED = "declined";

export function readMicConsent() {
  try {
    return localStorage.getItem(MIC_CONSENT_KEY);
  } catch {
    // If storage is unavailable, treat it as "never asked" rather than
    // letting it take down the boot sequence. Worst case the duck asks
    // again next time, which is the safe direction to fail in.
    return null;
  }
}

export function writeMicConsent(value) {
  try {
    localStorage.setItem(MIC_CONSENT_KEY, value);
  } catch {
    // Nothing to do - the duck still behaves correctly this session.
  }
}
