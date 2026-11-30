use super::*;
use buzz_credential_store::Error as StoreError;
use std::collections::HashMap;
use std::sync::Condvar;

const PLUGIN: &str = "example.keys";

/// An in-memory key store whose reads can be held open, as an OS prompt would.
#[derive(Default)]
struct FakeKeys {
    items: Mutex<HashMap<String, Vec<u8>>>,
    held: Mutex<bool>,
    released: Condvar,
    waiting: Mutex<usize>,
}
impl FakeKeys {
    fn hold(&self, held: bool) {
        *self.held.lock().unwrap() = held;
        self.released.notify_all();
    }
    fn waiting(&self) -> usize {
        *self.waiting.lock().unwrap()
    }
}
impl secret_vault::Keys for FakeKeys {
    fn read(&self, account: &str) -> Result<Zeroizing<Vec<u8>>, StoreError> {
        let mut held = self.held.lock().unwrap();
        if *held {
            *self.waiting.lock().unwrap() += 1;
            while *held {
                held = self.released.wait(held).unwrap();
            }
            *self.waiting.lock().unwrap() -= 1;
        }
        drop(held);
        let items = self.items.lock().unwrap();
        items
            .get(account)
            .map(|value| Zeroizing::new(value.clone()))
            .ok_or(StoreError::Absent)
    }
    fn add(&self, account: &str, value: &[u8]) -> Result<(), StoreError> {
        let mut items = self.items.lock().unwrap();
        if items.contains_key(account) {
            return Err(StoreError::Occupied);
        }
        items.insert(account.into(), value.into());
        Ok(())
    }
    fn delete(&self, account: &str) -> Result<(), StoreError> {
        self.items.lock().unwrap().remove(account);
        Ok(())
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    manager: Manager,
    revision: String,
    identity: IdentityHost,
    viewer: String,
    keys: Arc<FakeKeys>,
    vault: Arc<Vault>,
    namespace: String,
    slot: SecretSlot,
    secrets: HostSecrets,
}
fn fixture() -> Fixture {
    fixture_with(Mode::Packaged, DEADLINE)
}
fn fixture_with(mode: Mode, deadline: Duration) -> Fixture {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let mut manager = Manager::open_test(base.join("plugins"), "test").unwrap();
    let (root, namespace) = manager.credential_context().unwrap();
    let keys = Arc::new(FakeKeys::default());
    let vault = Arc::new(Vault::open(root, keys.clone()).unwrap());
    let secrets =
        HostSecrets::with_deadline(Ok((vault.clone(), namespace.clone())), mode, deadline);
    let retire = secrets.clone();
    manager.on_retire(move |what| retire.retire(what));
    let source = base.join("source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("plugin.js"), "export function apply() {}").unwrap();
    let manifest = serde_json::json!({
        "id": PLUGIN, "name": "Example keys", "apiVersion": 1,
        "host": {"networkOrigins": ["https://api.example.test"], "secrets": [{
            "id": "api", "label": "API key", "origins": ["https://api.example.test"],
            "header": "authorization", "scheme": "Bearer"}]}
    });
    std::fs::write(source.join("manifest.json"), manifest.to_string()).unwrap();
    buzzodz_plugins::sign_release(&source, &nostr::key::SecretKey::generate().to_secret_hex())
        .unwrap();
    let catalog = manager.install(&source).unwrap();
    let revision = catalog
        .plugins
        .iter()
        .find(|p| p.manifest.id == PLUGIN)
        .unwrap()
        .revision
        .clone();
    manager.change("enable", PLUGIN).unwrap();
    let identity = IdentityHost::fixture();
    let viewer = identity.current_viewer().unwrap().unwrap();
    let slot = manager
        .credential_target(PLUGIN, &revision, "api", &viewer)
        .unwrap()
        .slot;
    Fixture {
        slot,
        _temp: temp,
        manager,
        revision,
        identity,
        viewer,
        keys,
        vault,
        namespace,
        secrets,
    }
}
impl Fixture {
    async fn status(&self) -> Result<SlotState, String> {
        self.secrets
            .status(
                self.manager.clone(),
                &self.identity,
                PLUGIN.into(),
                self.revision.clone(),
                "api".into(),
            )
            .await
    }
    async fn open(&self) -> Result<Opened, String> {
        self.secrets
            .open(
                self.manager.clone(),
                &self.identity,
                PLUGIN.into(),
                self.revision.clone(),
                "api".into(),
            )
            .await
    }
    /// A new form, verified and showing.
    async fn form(&self) -> (Arc<Session>, Context) {
        let Opened::New(session) = self.open().await.unwrap() else {
            panic!("a form was already open");
        };
        self.secrets.ready(&session, true).unwrap();
        let context = self.context(&session).await.unwrap();
        (session, context)
    }
    async fn context(&self, session: &Session) -> Result<Context, String> {
        self.secrets
            .context(&self.identity, session.label(), true)
            .await
    }
    async fn submit(&self, session: &Session, token: &str, value: &str) -> Result<(), String> {
        self.secrets
            .submit(
                self.manager.clone(),
                &self.identity,
                session.label(),
                true,
                token,
                Zeroizing::new(value.into()),
            )
            .await
    }
    fn saved(&self) -> Option<Vec<u8>> {
        self.vault
            .read(&self.viewer, &self.namespace, PLUGIN, &self.slot)
            .ok()
            .map(|value| value.to_vec())
    }
    async fn idle(&self) {
        let until = tokio::time::Instant::now() + Duration::from_secs(10);
        while self.secrets.running() > 0 {
            assert!(
                tokio::time::Instant::now() < until,
                "a worker never returned"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_the_current_forms_own_document_can_save_and_only_once() {
    let f = fixture();
    assert_eq!(f.status().await, Ok(SlotState::Missing));
    let (session, context) = f.form().await;
    assert!(!context.replace);
    assert_eq!(
        (context.plugin.as_str(), context.slot.id.as_str()),
        ("Example keys", "api")
    );
    // Opening the same form again shows it; nothing else may open meanwhile.
    assert!(matches!(f.open().await, Ok(Opened::Existing(label)) if label == session.label()));
    // Another webview, or this one on another document, gets nothing.
    let token = context.token.clone();
    for (label, document) in [
        ("main", true),
        ("secret-entry-other", true),
        (session.label(), false),
    ] {
        assert!(f
            .secrets
            .context(&f.identity, label, document)
            .await
            .is_err());
        let submit = f.secrets.submit(
            f.manager.clone(),
            &f.identity,
            label,
            document,
            &token,
            Zeroizing::new("first".into()),
        );
        assert!(submit.await.is_err());
        assert!(f.secrets.cancel(label, document, &token).is_err());
    }
    assert!(f
        .submit(&session, "0".repeat(64).as_str(), "first")
        .await
        .is_err());
    // A rejected value leaves the form open to correct it.
    assert_eq!(
        f.submit(&session, &token, "has space").await,
        Err(VALUE.into())
    );
    assert_eq!(f.saved(), None);
    f.submit(&session, &token, "first").await.unwrap();
    assert_eq!(f.saved().as_deref(), Some(&b"first"[..]));
    assert_eq!(f.status().await, Ok(SlotState::Saved));
    assert!(f.submit(&session, &token, "again").await.is_err());
    assert!(f.secrets.cancel(session.label(), true, &token).is_err());

    // Replace, then Cancel: the saved value stays.
    let (next, context) = f.form().await;
    assert!(context.replace);
    assert_ne!(next.label(), session.label());
    assert_ne!(context.token, token);
    f.secrets
        .cancel(next.label(), true, &context.token)
        .unwrap();
    assert!(f.submit(&next, &context.token, "second").await.is_err());
    assert_eq!(f.saved().as_deref(), Some(&b"first"[..]));
    let (next, context) = f.form().await;
    f.submit(&next, &context.token, "second").await.unwrap();
    assert_eq!(f.saved().as_deref(), Some(&b"second"[..]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_form_retired_while_the_key_store_waits_never_saves() {
    let f = fixture_with(Mode::Packaged, Duration::from_millis(300));
    f.vault
        .save(&f.viewer, &f.namespace, PLUGIN, &f.slot, b"old")
        .unwrap();
    let (session, context) = f.form().await;
    f.keys.hold(true);
    // The caller stops waiting; the worker keeps its place and its locks.
    assert_eq!(
        f.submit(&session, &context.token, "new").await,
        Err(LATE.into())
    );
    assert_eq!(f.keys.waiting(), 1);
    assert_eq!(f.secrets.running(), 1);
    assert!(f.context(&session).await.is_err());
    // The owner's vault is still held, so a new form can't start yet, and
    // sign-out can't take the lifetime fence out from under the worker.
    assert!(f.open().await.is_err());
    assert!(!f.vault.root().lifetime().unwrap().try_exclusive());
    f.keys.hold(false);
    f.idle().await;
    assert_eq!(f.saved().as_deref(), Some(&b"old"[..]));
    assert!(f.vault.root().lifetime().unwrap().try_exclusive());

    // A new main document, mid-save, wins the same way.
    let f = fixture();
    f.vault
        .save(&f.viewer, &f.namespace, PLUGIN, &f.slot, b"old")
        .unwrap();
    let (session, context) = f.form().await;
    f.keys.hold(true);
    let saving = {
        let (secrets, manager, identity) =
            (f.secrets.clone(), f.manager.clone(), f.identity.clone());
        let (label, token) = (session.label().to_owned(), context.token.clone());
        tokio::spawn(async move {
            secrets
                .submit(
                    manager,
                    &identity,
                    &label,
                    true,
                    &token,
                    Zeroizing::new("new".into()),
                )
                .await
        })
    };
    while f.keys.waiting() == 0 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    f.secrets.page_load();
    f.keys.hold(false);
    assert!(saving.await.unwrap().is_err());
    f.idle().await;
    assert_eq!(f.saved().as_deref(), Some(&b"old"[..]));
    assert_eq!(f.status().await, Ok(SlotState::Saved));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn management_documents_identity_and_quitting_each_retire_the_form() {
    let f = fixture();
    let retired = |session: Arc<Session>, token: String| {
        let f = &f;
        async move {
            assert!(f.context(&session).await.is_err());
            assert!(f.submit(&session, &token, "late").await.is_err());
            assert_eq!(f.saved(), None);
        }
    };
    // Plugin management, through the manager's own route.
    let (session, context) = f.form().await;
    f.manager.change("disable", PLUGIN).unwrap();
    retired(session, context.token).await;
    f.manager.change("enable", PLUGIN).unwrap();
    // The main document reloads.
    let (session, context) = f.form().await;
    f.secrets.page_load();
    retired(session, context.token).await;
    // The form's own document loads a second time, or its window closes.
    let (session, context) = f.form().await;
    f.secrets.entry_load(session.label());
    f.context(&session).await.unwrap();
    f.secrets.entry_load(session.label());
    retired(session, context.token).await;
    let (session, context) = f.form().await;
    f.secrets.entry_closed(session.label());
    retired(session, context.token).await;
    // A sign-out attempt holds new work off only while it runs.
    let (session, context) = f.form().await;
    let paused = f.secrets.pause().await;
    retired(session, context.token).await;
    assert_eq!(f.status().await, Err(STOPPED.into()));
    assert!(f.open().await.is_err());
    drop(paused);
    // Signed out: the identity is closed.
    let (session, context) = f.form().await;
    f.identity.close();
    retired(session, context.token).await;
    assert!(f.open().await.is_err());
    // Quitting.
    let f = fixture();
    let (session, context) = f.form().await;
    f.secrets.stop();
    assert!(f.context(&session).await.is_err());
    assert!(f.submit(&session, &context.token, "late").await.is_err());
    assert!(f.open().await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn forms_open_only_where_their_webview_is_verified_private() {
    for mode in [Mode::DevServer, Mode::Automated] {
        let f = fixture_with(mode, DEADLINE);
        assert!(f.open().await.is_err());
        // Nothing was reserved: no form, no credential work.
        assert_eq!(f.secrets.running(), 0);
        assert!(f.secrets.0.state().current.is_none());
    }
    let f = fixture();
    let Opened::New(session) = f.open().await.unwrap() else {
        panic!("a form was already open");
    };
    // The document asks before the webview is verified, then it can't be.
    let waiting = {
        let (secrets, identity, label) = (
            f.secrets.clone(),
            f.identity.clone(),
            session.label().to_owned(),
        );
        tokio::spawn(async move { secrets.context(&identity, &label, true).await.map(drop) })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(f.secrets.ready(&session, false).is_err());
    assert!(waiting.await.unwrap().is_err());
    // Nothing is left behind; the next form opens.
    let (_, context) = f.form().await;
    assert!(!context.replace);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stuck_workers_are_bounded_and_every_one_is_reclaimed() {
    let f = fixture_with(Mode::Packaged, Duration::from_millis(200));
    for round in 0..256 {
        let (session, context) = f.form().await;
        if round % 2 == 0 {
            f.secrets
                .cancel(session.label(), true, &context.token)
                .unwrap();
        } else {
            f.submit(&session, &context.token, &format!("value-{round}"))
                .await
                .unwrap();
        }
    }
    assert_eq!(f.saved().as_deref(), Some(&b"value-255"[..]));
    f.keys.hold(true);
    let mut stuck = Vec::new();
    for _ in 0..WORKERS {
        stuck.push(tokio::spawn({
            let (secrets, manager, identity, revision) = (
                f.secrets.clone(),
                f.manager.clone(),
                f.identity.clone(),
                f.revision.clone(),
            );
            async move {
                secrets
                    .status(manager, &identity, PLUGIN.into(), revision, "api".into())
                    .await
            }
        }));
    }
    for status in stuck {
        assert_eq!(status.await.unwrap(), Err(LATE.into()));
    }
    assert_eq!(f.secrets.running(), WORKERS);
    assert_eq!(f.status().await, Err(BUSY.into()));
    f.keys.hold(false);
    f.idle().await;
    assert_eq!(f.status().await, Ok(SlotState::Saved));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn clear_and_reset_remove_only_what_they_name() {
    let f = fixture();
    let other = "b".repeat(64);
    let slot = f.slot.clone();
    f.vault
        .save(&other, &f.namespace, PLUGIN, &slot, b"theirs")
        .unwrap();
    let (session, context) = f.form().await;
    f.submit(&session, &context.token, "mine").await.unwrap();
    // Clear retires an open form for the plugin before it removes the value.
    let (open, context) = f.form().await;
    f.secrets
        .clear(
            f.manager.clone(),
            &f.identity,
            PLUGIN.into(),
            f.revision.clone(),
            "api".into(),
        )
        .await
        .unwrap();
    assert!(f.submit(&open, &context.token, "late").await.is_err());
    assert_eq!(f.status().await, Ok(SlotState::Missing));
    let (session, context) = f.form().await;
    f.submit(&session, &context.token, "mine").await.unwrap();
    f.secrets.reset(&f.identity).await.unwrap();
    assert_eq!(f.status().await, Ok(SlotState::Missing));
    assert!(!f
        .keys
        .items
        .lock()
        .unwrap()
        .contains_key(&secret_vault::account(&f.viewer)));
    assert_eq!(
        f.vault
            .read(&other, &f.namespace, PLUGIN, &slot)
            .unwrap()
            .as_slice(),
        b"theirs"
    );
}

#[test]
fn only_the_built_entry_document_is_the_entry() {
    let local = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    let url = |path: &str| url::Url::parse(&format!("{local}{path}")).unwrap();
    assert!(is_document(&url("/secret-entry.html")));
    for path in [
        "/",
        "/index.html",
        "/secret-entry.html?x=1",
        "/secret-entry.html#token",
        "/assets/secret-entry.html",
    ] {
        assert!(!is_document(&url(path)), "{path}");
    }
    for other in [
        "http://localhost:1430/secret-entry.html",
        "https://example.org/secret-entry.html",
    ] {
        assert!(!is_document(&url::Url::parse(other).unwrap()), "{other}");
    }

    // Tauri answers a missing asset with index.html; under the entry label
    // that must load nothing, not the main app.
    let served = |path: &str, body: &'static str| {
        let mut response = tauri::http::Response::new(std::borrow::Cow::Borrowed(body.as_bytes()));
        entry_response(path, &mut response);
        let policy = response.headers().get("content-security-policy").cloned();
        (response.status().as_u16(), response.body().len(), policy)
    };
    let entry = r#"<head><meta name="buzz-document" content="secret-entry"></head>"#;
    assert_eq!(
        served(DOCUMENT, entry),
        (
            200,
            entry.len(),
            Some(tauri::http::HeaderValue::from_static(ENTRY_POLICY))
        )
    );
    assert_eq!(
        served(DOCUMENT, "<div id=root></div>"),
        (
            404,
            0,
            Some(tauri::http::HeaderValue::from_static(ENTRY_POLICY))
        )
    );
    assert_eq!(served("/assets/entry.js", "x"), (200, 1, None));
}
