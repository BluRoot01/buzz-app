//! Local snapshot of the current app-side Dock unread calculation.
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ReportStatus {
    Inactive,
    Loading,
    Ready,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ManualUnread {
    None,
    LocalOnly,
    Remote,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Contributor {
    channel_id: String,
    muted: bool,
    unread: Option<u32>,
    attention: Option<u32>,
    thread_count: u32,
    marked_count: u32,
    manual: ManualUnread,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct UnreadReport {
    status: ReportStatus,
    total: u32,
    contributors: Vec<Contributor>,
}

#[tauri::command]
pub(crate) async fn dock_diagnostics_save<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    report: UnreadReport,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Dock diagnostics belong to the main window".into());
    }
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        let app = window.app_handle();
        let directory = app
            .path()
            .app_log_dir()
            .map_err(|error| error.to_string())?;
        let version = app.package_info().version.to_string();
        tauri::async_runtime::spawn_blocking(move || save_diagnostics(&directory, &version, report))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = report;
        Err("Dock diagnostics are only available on macOS".into())
    }
}

#[cfg(any(target_os = "macos", test))]
fn save_diagnostics(
    directory: &std::path::Path,
    version: &str,
    report: UnreadReport,
) -> std::io::Result<()> {
    if report.contributors.len() > 64
        || (report.total as usize) < report.contributors.len()
        || (!matches!(report.status, ReportStatus::Ready) && report.total != 0)
        || report.contributors.iter().any(|entry| {
            entry.channel_id.is_empty()
                || entry.channel_id.len() > 256
                || !entry
                    .channel_id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        })
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Invalid Dock diagnostics report",
        ));
    }
    std::fs::create_dir_all(directory)?;
    // NamedTempFile is private and persist replaces the previous complete report.
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    let captured = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(std::io::Error::other)?
        .as_secs();
    serde_json::to_writer(
        file.as_file_mut(),
        &serde_json::json!({
            "version": version,
            "process": std::process::id(),
            "captured": captured,
            "report": report,
        }),
    )?;
    file.persist(directory.join("dock-unread.json"))?;
    Ok(())
}

#[cfg(test)]
mod diagnostics_tests {
    use super::*;

    #[test]
    fn saves_current_contributors_and_replaces_them_when_inactive() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("dock-unread.json");
        let report = serde_json::from_value(serde_json::json!({
            "status": "ready",
            "total": 1,
            "contributors": [{
                "channelId": "example-id",
                "muted": true,
                "unread": 2,
                "attention": 1,
                "threadCount": 1,
                "markedCount": 0,
                "manual": "none"
            }]
        }))
        .unwrap();
        save_diagnostics(directory.path(), "1.0.0", report).unwrap();
        let expand =
            || serde_json::from_slice::<serde_json::Value>(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            expand()["report"]["contributors"][0]["channelId"],
            "example-id"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        save_diagnostics(
            directory.path(),
            "1.0.0",
            UnreadReport {
                status: ReportStatus::Inactive,
                total: 0,
                contributors: vec![],
            },
        )
        .unwrap();
        assert_eq!(expand()["report"]["contributors"], serde_json::json!([]));
        assert_eq!(expand()["process"], std::process::id());
    }
}
