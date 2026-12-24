use crate::{CUSTOMER_DISPLAY_LABEL, MAIN_WINDOW_LABEL};
use serde::Serialize;
use serde_json::Value;
use std::{sync::Mutex, time::Instant};
use tauri::{Emitter, State, WebviewWindow};

#[derive(Default)]
pub struct DisplayStore(Mutex<Snapshot>);

#[derive(Default)]
struct Snapshot {
    session: u64,
    revision: u64,
    payload: Option<Value>,
    received: Option<Instant>,
    sent_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayRead {
    session: u64,
    revision: u64,
    payload: Option<Value>,
    age_ms: u64,
    sent_at: u64,
}

impl Snapshot {
    fn update(
        &mut self,
        session: u64,
        revision: u64,
        sent_at: u64,
        payload: Option<Value>,
    ) -> bool {
        // Keep the high-water mark even when clearing a cancelled or expired snapshot.
        if (session, revision) <= (self.session, self.revision) {
            return false;
        }
        *self = Self {
            session,
            revision,
            payload,
            received: Some(Instant::now()),
            sent_at,
        };
        true
    }

    fn read(&mut self) -> DisplayRead {
        let age_ms = self
            .received
            .map_or(0, |time| time.elapsed().as_millis() as u64);
        if age_ms >= 9000 {
            self.payload = None;
        }
        DisplayRead {
            session: self.session,
            revision: self.revision,
            payload: self.payload.clone(),
            age_ms,
            sent_at: self.sent_at,
        }
    }
}

#[tauri::command]
pub fn publish_customer_display(
    window: WebviewWindow,
    store: State<'_, DisplayStore>,
    session: u64,
    revision: u64,
    sent_at: u64,
    payload: Option<Value>,
) -> Result<(), String> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Err("Only the cashier can publish display data".into());
    }
    let changed = store
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .update(session, revision, sent_at, payload);
    if changed {
        // Events only wake the reader. A delayed event cannot replay an old QR.
        let _ = window.emit_to(
            CUSTOMER_DISPLAY_LABEL,
            "customer-display-state-changed",
            (session, revision),
        );
    }
    Ok(())
}

#[tauri::command]
pub fn read_customer_display(
    window: WebviewWindow,
    store: State<'_, DisplayStore>,
) -> Result<DisplayRead, String> {
    if window.label() != CUSTOMER_DISPLAY_LABEL {
        return Err("Only the customer window can read display data".into());
    }
    Ok(store.0.lock().map_err(|e| e.to_string())?.read())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancellation_and_reload_reject_late_writes() {
        let mut snapshot = Snapshot::default();
        assert!(snapshot.update(1, 2, 10, Some(Value::from("qr"))));
        assert!(snapshot.update(1, 3, 11, None));
        assert!(!snapshot.update(1, 2, 10, Some(Value::from("qr"))));
        assert!(snapshot.read().payload.is_none());
        assert!(snapshot.update(2, 1, 12, Some(Value::from("cart"))));
        assert!(!snapshot.update(1, 4, 11, Some(Value::from("qr"))));
        assert_eq!(snapshot.read().payload.unwrap(), "cart");
    }

    #[test]
    fn reads_do_not_refresh_heartbeat() {
        let mut snapshot = Snapshot::default();
        snapshot.update(1, 1, 10, Some(Value::from("qr")));
        snapshot.received = Some(Instant::now() - std::time::Duration::from_secs(10));
        assert!(snapshot.read().payload.is_none());
        assert!(snapshot.read().age_ms >= 10000);
    }
}
