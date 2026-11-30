//! Saved plugin credentials, owned natively: at most one isolated entry form,
//! and a few workers that own every vault operation until it really returns.
//!
//! The main view may ask for a slot's state, open its form, clear it or reset
//! this identity's credentials. Only the current form's own webview may read
//! its context, save or cancel. A form saves only while it is still current:
//! the check runs under the session's gate around the vault file's actual
//! rename, so anything that retires the form first wins, and once the rename
//! has happened nothing pretends to undo it.
//!
//! A plugin's credential request is one more piece of that work: it keeps its
//! worker's place and the vault's read locks until its request has really
//! ended, and it is handed to the network and answered only while nothing has
//! retired it. Retirement after the handoff discards the answer; it can't
//! recall the request.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use buzzodz_plugins::secret_slots::SecretSlot;
use buzzodz_plugins::secret_vault::{self, Fingerprint, Retained, SlotState, Vault};
use buzzodz_plugins::{CredentialTarget, Manager, Retire};
use serde::Serialize;
use zeroize::Zeroizing;

use crate::identity::IdentityHost;
use crate::PluginManager;
use tauri::{Manager as _, Runtime, Webview, WebviewUrl, WebviewWindowBuilder};

#[cfg(test)]
pub(crate) mod tests;

/// Every entry webview's label starts with this; each opening adds a fresh UUID.
pub(crate) const LABEL_PREFIX: &str = "secret-entry-";
const DOCUMENT: &str = "/secret-entry.html";
/// Custody workers running at once, stuck ones included.
const WORKERS: usize = 4;
/// How long a caller waits for a worker; the worker itself keeps running.
const DEADLINE: Duration = Duration::from_secs(30);
/// How long a new form's document waits for its webview to be verified private.
const READY_WAIT: Duration = Duration::from_secs(10);
/// How long Reset and sign-out wait for running credential work to finish.
const DRAIN: Duration = Duration::from_secs(2);

/// The entry document's response policy; its page carries the same one in a
/// meta tag, so the stricter of either and the app's own always applies.
pub(crate) const ENTRY_POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
    font-src 'self'; img-src 'none'; connect-src ipc: http://ipc.localhost; object-src 'none'; \
    frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const UNAVAILABLE: &str = "Saved plugin credentials are unavailable";
const BUSY: &str = "Saved plugin credentials are in use; try again in a moment";
const GONE: &str = "This form is no longer open";
const STOPPED: &str = "Buzz is closing or signing out";
const RELOADED: &str = "Buzz reloaded; try again";
const NO_IDENTITY: &str = "Set up your identity first";
const LATE: &str = "Buzz couldn't confirm the result in time; check the credential's status";
const FAILED: &str = "Credential work stopped unexpectedly; check the credential's status";
const UNREADABLE: &str = "The saved credential can't be read; reset saved plugin credentials first";
const RESET_UNFINISHED: &str =
    "Reset may not have finished; check the status of saved plugin credentials";
const VALUE: &str = "A credential must be 1–512 visible ASCII characters, with no spaces";
const UNUSABLE: &str = "This plugin can't use that credential now; nothing was sent";
const MISSING: &str = "No credential is saved for this request; nothing was sent";
const UNREADABLE_REQUEST: &str =
    "The saved credential can't be read; check its status in Settings. Nothing was sent";
pub(crate) const RETIRED: &str = "Plugins or Buzz changed while the request ran";
pub(crate) const LATE_REQUEST: &str = "Host request timed out";

/// Why native entry can't run in this build, if it can't.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// A packaged build serving the built entry document.
    Packaged,
    /// `tauri dev`: pages come from the Vite server, outside the entry policy.
    DevServer,
    /// An automation bridge can evaluate script in Buzz's webviews.
    Automated,
}

/// What the entry document shows: all of it derived natively.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Context {
    token: String,
    plugin: String,
    slot: SecretSlot,
    replace: bool,
}

/// A form already open for exactly this target, or the one just reserved.
pub(crate) enum Opened {
    Existing(String),
    New(Arc<Session>),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    /// Reserved; its webview isn't verified yet.
    Opening,
    Editing,
    Submitting,
    /// The vault file was renamed into place.
    Committed,
    Retired,
}

/// One opening of the entry form.
pub(crate) struct Session {
    label: String,
    token: String,
    viewer: String,
    page: u64,
    target: CredentialTarget,
    seen: Fingerprint,
    replace: bool,
    /// The publication gate: held only around the vault file's rename.
    phase: Mutex<Phase>,
    loaded: AtomicBool,
    close: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}
impl Session {
    pub(crate) fn label(&self) -> &str {
        &self.label
    }
    fn phase(&self) -> MutexGuard<'_, Phase> {
        self.phase.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn is(&self, id: &str, revision: &str, slot: &str, viewer: &str, page: u64) -> bool {
        self.target.id == id
            && self.target.revision == revision
            && self.target.slot.id == slot
            && self.viewer == viewer
            && self.page == page
    }
    /// Retire unless already committed; then close its view.
    fn retire(&self) {
        {
            let mut phase = self.phase();
            if *phase != Phase::Committed {
                *phase = Phase::Retired;
            }
        }
        self.close_view();
    }
    fn close_view(&self) {
        let close = self.close.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(close) = close {
            close();
        }
    }
}

struct State {
    stopped: bool,
    paused: usize,
    /// Main document generation; a new document invalidates every session.
    page: u64,
    /// A form being opened, before it has a session.
    opening: Option<Arc<Reservation>>,
    current: Option<Arc<Session>>,
    /// Credential requests still running; each holds a worker permit.
    requests: Vec<Arc<Ticket>>,
}

/// One credential request, from admission until its work really returns.
/// Its flags change only under the state lock.
struct Ticket {
    plugin: String,
    viewer: String,
    page: u64,
    retired: AtomicBool,
    issued: AtomicBool,
}

/// What a form being opened is for, so retirement can cancel it.
struct Reservation {
    plugin: String,
}
/// Holds a reservation until the form has a session; leaves a newer one alone.
struct Reserved<'a>(&'a HostSecrets, Arc<Reservation>);
impl Drop for Reserved<'_> {
    fn drop(&mut self) {
        let mut state = self.0 .0.state();
        if state
            .opening
            .as_ref()
            .is_some_and(|r| Arc::ptr_eq(r, &self.1))
        {
            state.opening = None;
        }
    }
}

struct Owner {
    custody: Result<(Arc<Vault>, String), String>,
    mode: Mode,
    deadline: Duration,
    state: Mutex<State>,
    workers: Mutex<usize>,
    /// Taken around each identity peek, which never waits, so concurrent
    /// credential work can't see its own peeks as a busy identity.
    peek: Mutex<()>,
}

/// Holds a custody worker's place until the worker itself returns.
struct Permit(Arc<Owner>);
impl Drop for Permit {
    fn drop(&mut self) {
        *self.0.workers.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
    }
}

/// Refuses new credential work until dropped; for a sign-out attempt.
pub(crate) struct Paused(Arc<Owner>);
impl Drop for Paused {
    fn drop(&mut self) {
        self.0.state().paused -= 1;
    }
}

#[derive(Clone)]
pub(crate) struct HostSecrets(Arc<Owner>);

impl HostSecrets {
    /// `custody` is this process's one vault, opened from the native root, and
    /// the plugin profile's namespace in it.
    pub(crate) fn new(custody: Result<(Arc<Vault>, String), String>, mode: Mode) -> Self {
        Self::with_deadline(custody, mode, DEADLINE)
    }
    fn with_deadline(
        custody: Result<(Arc<Vault>, String), String>,
        mode: Mode,
        deadline: Duration,
    ) -> Self {
        Self(Arc::new(Owner {
            custody,
            mode,
            deadline,
            state: Mutex::new(State {
                stopped: false,
                paused: 0,
                page: 0,
                opening: None,
                current: None,
                requests: Vec::new(),
            }),
            workers: Mutex::new(0),
            peek: Mutex::new(()),
        }))
    }
    /// Opens this process's vault: no key is read until a credential is used.
    pub(crate) fn custody(
        manager: &Result<Manager, String>,
    ) -> Result<(Arc<Vault>, String), String> {
        let manager = manager.as_ref().map_err(|_| UNAVAILABLE.to_owned())?;
        let (root, namespace) = manager.credential_context().map_err(String::from)?;
        let keys = Arc::new(secret_vault::OsKeys(root.build()));
        let vault = Vault::open(root, keys).map_err(String::from)?;
        Ok((Arc::new(vault), namespace))
    }

    /// Management is about to change `what`: retire its form and requests at once.
    pub(crate) fn retire(&self, what: Retire<'_>) {
        let session = {
            let mut state = self.0.state();
            for ticket in &state.requests {
                if !matches!(what, Retire::Plugin(id) if ticket.plugin != id) {
                    ticket.retired.store(true, Ordering::SeqCst);
                }
            }
            if state
                .opening
                .as_ref()
                .is_some_and(|r| !matches!(what, Retire::Plugin(id) if r.plugin != id))
            {
                state.opening = None;
            }
            match (&state.current, what) {
                (Some(session), Retire::Plugin(id)) if session.target.id != id => None,
                (Some(_), _) => state.current.take(),
                (None, _) => None,
            }
        };
        if let Some(session) = session {
            session.retire();
        }
    }
    /// A new main document: nothing the old one started may finish.
    pub(crate) fn page_load(&self) {
        {
            let mut state = self.0.state();
            state.page = state.page.wrapping_add(1);
        }
        self.retire(Retire::All);
    }
    /// Buzz is quitting or its main window closed for good.
    pub(crate) fn stop(&self) {
        self.0.state().stopped = true;
        self.retire(Retire::All);
    }
    /// Retire every form and refuse new work until the guard drops, then wait
    /// briefly for running work. Work still running keeps what it holds.
    pub(crate) async fn pause(&self) -> Paused {
        self.0.state().paused += 1;
        let paused = Paused(self.0.clone());
        self.retire(Retire::All);
        self.drain().await;
        paused
    }
    async fn drain(&self) {
        let until = tokio::time::Instant::now() + DRAIN;
        while self.running() > 0 && tokio::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    fn running(&self) -> usize {
        *self.0.workers.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The slot's saved state for the current identity.
    pub(crate) async fn status(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        id: String,
        revision: String,
        slot: String,
    ) -> Result<SlotState, String> {
        let (viewer, page) = self.admit(identity)?;
        let (vault, namespace) = self.vault()?;
        let state = {
            let viewer = viewer.clone();
            self.run(move || {
                let target = manager.credential_target(&id, &revision, &slot, &viewer)?;
                let (state, _) = vault
                    .status(&viewer, &namespace, &target.id, &target.slot)
                    .map_err(String::from)?;
                // Management may have changed the plugin while the vault was read.
                manager.credential_current(&target, &viewer)?;
                Ok::<_, String>(state)
            })
            .await??
        };
        self.current_for(page, &viewer, identity)?;
        Ok(state)
    }

    /// Reserve the form for this target, or name the one already open for it.
    pub(crate) async fn open(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        id: String,
        revision: String,
        slot: String,
    ) -> Result<Opened, String> {
        match self.0.mode {
            Mode::Packaged => {}
            Mode::DevServer => return Err("Credential entry needs a packaged build of Buzz".into()),
            Mode::Automated => {
                return Err("Credential entry is unavailable while automation is attached".into())
            }
        }
        let (viewer, page) = self.admit(identity)?;
        let reserved = match self.reserve(&id, &revision, &slot, &viewer, page)? {
            Ok(reserved) => reserved,
            Err(opened) => return Ok(opened),
        };
        let (vault, namespace) = self.vault()?;
        let found = {
            let viewer = viewer.clone();
            let (id, revision, slot) = (id.clone(), revision.clone(), slot.clone());
            self.run(move || {
                let target = manager.credential_target(&id, &revision, &slot, &viewer)?;
                let (state, seen) = vault
                    .status(&viewer, &namespace, &target.id, &target.slot)
                    .map_err(String::from)?;
                manager.credential_current(&target, &viewer)?;
                Ok::<_, String>((target, state, seen))
            })
            .await??
        };
        let (target, state, seen) = found;
        if state == SlotState::Unreadable {
            return Err(UNREADABLE.into());
        }
        self.owns_viewer(&viewer, identity)?;
        let mut current = self.0.state();
        if current.stopped || current.paused > 0 {
            return Err(STOPPED.into());
        }
        if current.page != page {
            return Err(RELOADED.into());
        }
        // Retired while its status was read: Close, a new document or management.
        if !current
            .opening
            .as_ref()
            .is_some_and(|r| Arc::ptr_eq(r, &reserved.1))
        {
            return Err(GONE.into());
        }
        current.opening = None;
        let session = Arc::new(Session {
            label: format!("{LABEL_PREFIX}{}", uuid::Uuid::new_v4()),
            token: token()?,
            viewer,
            page,
            target,
            seen,
            replace: state == SlotState::Saved,
            phase: Mutex::new(Phase::Opening),
            loaded: AtomicBool::new(false),
            close: Mutex::new(None),
        });
        current.current = Some(session.clone());
        Ok(Opened::New(session))
    }
    /// Reserve the one form before any wait, so retirement can cancel it;
    /// or name the form already open for exactly this target.
    fn reserve(
        &self,
        id: &str,
        revision: &str,
        slot: &str,
        viewer: &str,
        page: u64,
    ) -> Result<Result<Reserved<'_>, Opened>, String> {
        let mut state = self.0.state();
        match &state.current {
            Some(session) if session.is(id, revision, slot, viewer, page) => {
                return Ok(Err(Opened::Existing(session.label.clone())));
            }
            Some(_) => return Err("Another credential form is open".into()),
            None => {}
        }
        if state.opening.is_some() {
            return Err("Another credential form is open".into());
        }
        let reservation = Arc::new(Reservation {
            plugin: id.to_owned(),
        });
        state.opening = Some(reservation.clone());
        Ok(Ok(Reserved(self, reservation)))
    }
    /// How to close `session`'s view; runs at once if it's already retired.
    pub(crate) fn on_close(&self, session: &Session, close: impl FnOnce() + Send + 'static) {
        *session.close.lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(close));
        if matches!(*session.phase(), Phase::Retired | Phase::Committed) {
            session.close_view();
        }
    }
    /// The form's webview was verified private, or couldn't be.
    pub(crate) fn ready(&self, session: &Arc<Session>, private: bool) -> Result<(), String> {
        if private {
            let mut phase = session.phase();
            if *phase == Phase::Opening && self.is_current(session) {
                *phase = Phase::Editing;
                return Ok(());
            }
            drop(phase);
            self.end(session);
            return Err(GONE.into());
        }
        self.end(session);
        Err("This device's web view can't open a private credential form".into())
    }
    /// Retire `session` and forget it if it's still the current one.
    pub(crate) fn end(&self, session: &Arc<Session>) {
        {
            let mut state = self.0.state();
            if state
                .current
                .as_ref()
                .is_some_and(|c| Arc::ptr_eq(c, session))
            {
                state.current = None;
            }
        }
        session.retire();
    }

    /// The entry webview started loading a document: only its first may run.
    pub(crate) fn entry_load(&self, label: &str) {
        if let Some(session) = self.by_label(label) {
            if session.loaded.swap(true, Ordering::SeqCst) {
                self.end(&session);
            }
        }
    }
    /// The entry webview is closing or gone.
    pub(crate) fn entry_closed(&self, label: &str) {
        if let Some(session) = self.by_label(label) {
            self.end(&session);
        }
    }

    /// The form's context, once its webview is verified.
    pub(crate) async fn context(
        &self,
        identity: &IdentityHost,
        label: &str,
        document: bool,
    ) -> Result<Context, String> {
        let session = self.caller(label, document)?;
        let until = tokio::time::Instant::now() + READY_WAIT;
        loop {
            match *session.phase() {
                Phase::Editing => break,
                Phase::Opening if tokio::time::Instant::now() < until => {}
                _ => return Err(GONE.into()),
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        self.owns(&session, identity)?;
        Ok(Context {
            token: session.token.clone(),
            plugin: session.target.name.clone(),
            slot: session.target.slot.clone(),
            replace: session.replace,
        })
    }

    /// Save the form's value. Success means the vault file was replaced.
    pub(crate) async fn submit(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        label: &str,
        document: bool,
        token: &str,
        value: Zeroizing<String>,
    ) -> Result<(), String> {
        let session = self.caller(label, document)?;
        if session.token != token {
            return Err(GONE.into());
        }
        if value.is_empty() || value.len() > 512 || !value.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(VALUE.into());
        }
        let (vault, namespace) = self.vault()?;
        let permit = self.permit()?;
        {
            let mut phase = session.phase();
            if *phase != Phase::Editing {
                return Err(GONE.into());
            }
            self.owns(&session, identity)?;
            *phase = Phase::Submitting;
        }
        let (owner, worker, identity) = (self.clone(), session.clone(), identity.clone());
        let saved = self
            .spawn(permit, move || {
                let mut changed = None;
                let saved = vault.save_checked(
                    &worker.viewer,
                    &namespace,
                    &worker.target.id,
                    &worker.target.slot,
                    value.as_bytes(),
                    Some(&worker.seen),
                    &mut |publish| {
                        // After any OS prompt, with the vault's locks still held.
                        if let Err(error) =
                            manager.credential_current(&worker.target, &worker.viewer)
                        {
                            changed = Some(error);
                            return Err(secret_vault::Error::Closed);
                        }
                        owner.commit(&worker, &identity, publish)
                    },
                );
                drop(value);
                saved.map_err(|error| Failure {
                    // Nothing was written, and the form is still current.
                    retry: changed.is_none()
                        && matches!(
                            error,
                            secret_vault::Error::Busy | secret_vault::Error::Store(_)
                        ),
                    message: changed.unwrap_or_else(|| error.to_string()),
                })
            })
            .await;
        match saved {
            Ok(Ok(())) => {
                self.end(&session);
                Ok(())
            }
            Ok(Err(Failure { message, retry })) => {
                let mut phase = session.phase();
                if retry && *phase == Phase::Submitting {
                    *phase = Phase::Editing;
                } else {
                    drop(phase);
                    self.end(&session);
                }
                Err(message)
            }
            Err(error) => {
                self.end(&session);
                Err(error)
            }
        }
    }
    /// Publish under the session's gate, only while it is still the current
    /// form of the current page and identity.
    fn commit(
        &self,
        session: &Arc<Session>,
        identity: &IdentityHost,
        publish: &mut dyn FnMut() -> secret_vault::Result<()>,
    ) -> secret_vault::Result<()> {
        let mut phase = session.phase();
        if *phase != Phase::Submitting
            || !self.is_current(session)
            || self.owns(session, identity).is_err()
        {
            return Err(secret_vault::Error::Closed);
        }
        publish()?;
        *phase = Phase::Committed;
        Ok(())
    }

    /// Close the form without saving; a save already renamed stays saved.
    pub(crate) fn cancel(&self, label: &str, document: bool, token: &str) -> Result<(), String> {
        let session = self.caller(label, document)?;
        if session.token != token {
            return Err(GONE.into());
        }
        self.end(&session);
        Ok(())
    }

    /// Remove the slot's saved credential.
    pub(crate) async fn clear(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        id: String,
        revision: String,
        slot: String,
    ) -> Result<(), String> {
        let (viewer, page) = self.admit(identity)?;
        self.retire(Retire::Plugin(&id));
        let (vault, namespace) = self.vault()?;
        let (owner, identity) = (self.clone(), identity.clone());
        self.run(move || {
            let target = manager.credential_target(&id, &revision, &slot, &viewer)?;
            let mut changed = None;
            vault
                .clear_checked(
                    &viewer,
                    &namespace,
                    &target.id,
                    &target.slot.id,
                    &mut |publish| {
                        if let Err(error) = manager.credential_current(&target, &viewer) {
                            changed = Some(error);
                            return Err(secret_vault::Error::Closed);
                        }
                        // The state lock orders this against a new main document.
                        let _state = owner
                            .current_locked(page, &viewer, &identity)
                            .map_err(|_| secret_vault::Error::Closed)?;
                        publish()
                    },
                )
                .map_err(|error| changed.unwrap_or_else(|| error.to_string()))
        })
        .await?
    }

    /// Delete this identity's saved plugin credentials in this build, across
    /// its profiles. Other identities' are untouched.
    pub(crate) async fn reset(&self, identity: &IdentityHost) -> Result<(), String> {
        let (viewer, page) = self.admit(identity)?;
        let (vault, _) = self.vault()?;
        self.retire(Retire::All);
        self.drain().await;
        let (owner, identity) = (self.clone(), identity.clone());
        self.run(move || {
            let mut refused = None;
            let mut begun = false;
            // Checked with every lock held, right before the key is deleted;
            // nothing is held across the deletion itself.
            let reset = vault.reset_checked(&viewer, &mut || {
                if let Err(error) = owner.current_locked(page, &viewer, &identity) {
                    refused = Some(error);
                    return Err(secret_vault::Error::Closed);
                }
                begun = true;
                Ok(())
            });
            match (reset, refused) {
                (Ok(()), _) => Ok(()),
                (Err(_), Some(refused)) => Err(refused),
                (Err(_), None) if begun => Err(RESET_UNFINISHED.into()),
                (Err(error), None) => Err(error.to_string()),
            }
        })
        .await?
    }

    /// Admit a credential request for `plugin`: a worker permit and a ticket
    /// that retirement can reach, both taken before anything waits.
    pub(crate) fn admit_request(
        &self,
        identity: &IdentityHost,
        plugin: &str,
    ) -> Result<(Live, Waiter), String> {
        let (viewer, page) = self.admit(identity)?;
        self.register(viewer, page, plugin)
    }
    /// Registers a request admitted on `page`, which retirement since then
    /// refuses: the ticket must never adopt a newer page.
    fn register(&self, viewer: String, page: u64, plugin: &str) -> Result<(Live, Waiter), String> {
        let (vault, namespace) = self.vault()?;
        let permit = self.permit()?;
        let mut state = self.0.state();
        if state.stopped || state.paused > 0 {
            return Err(STOPPED.into());
        }
        if state.page != page {
            return Err(RETIRED.into());
        }
        let ticket = Arc::new(Ticket {
            plugin: plugin.to_owned(),
            viewer,
            page,
            retired: AtomicBool::new(false),
            issued: AtomicBool::new(false),
        });
        state.requests.push(ticket.clone());
        drop(state);
        let live = Live {
            owner: self.clone(),
            ticket: ticket.clone(),
            vault,
            namespace,
            _permit: permit,
        };
        Ok((live, Waiter(self.clone(), ticket)))
    }

    fn admit(&self, identity: &IdentityHost) -> Result<(String, u64), String> {
        let page = {
            let state = self.0.state();
            if state.stopped || state.paused > 0 {
                return Err(STOPPED.into());
            }
            state.page
        };
        Ok((self.viewer(identity)?, page))
    }
    fn viewer(&self, identity: &IdentityHost) -> Result<String, String> {
        self.peek(identity)?.ok_or_else(|| NO_IDENTITY.into())
    }
    /// Admission is open, `page` is the main document and `viewer` the
    /// identity; holding the result orders work against retirement.
    fn current_locked(
        &self,
        page: u64,
        viewer: &str,
        identity: &IdentityHost,
    ) -> Result<MutexGuard<'_, State>, String> {
        let state = self.0.state();
        if state.stopped || state.paused > 0 {
            return Err(STOPPED.into());
        }
        if state.page != page {
            return Err(RELOADED.into());
        }
        self.owns_viewer(viewer, identity)?;
        Ok(state)
    }
    fn current_for(&self, page: u64, viewer: &str, identity: &IdentityHost) -> Result<(), String> {
        self.current_locked(page, viewer, identity).map(drop)
    }
    /// The session is current for this page and admission is open.
    fn is_current(&self, session: &Arc<Session>) -> bool {
        let state = self.0.state();
        !state.stopped
            && state.paused == 0
            && state.page == session.page
            && state
                .current
                .as_ref()
                .is_some_and(|c| Arc::ptr_eq(c, session))
    }
    /// The identity that opened the form is still the current one.
    fn peek(&self, identity: &IdentityHost) -> Result<Option<String>, String> {
        let _peek = self.0.peek.lock().unwrap_or_else(|e| e.into_inner());
        identity.current_viewer()
    }
    fn owns(&self, session: &Session, identity: &IdentityHost) -> Result<(), String> {
        self.owns_viewer(&session.viewer, identity)
    }
    fn owns_viewer(&self, viewer: &str, identity: &IdentityHost) -> Result<(), String> {
        match self.peek(identity) {
            Ok(Some(current)) if current == viewer => Ok(()),
            _ => Err(GONE.into()),
        }
    }
    fn by_label(&self, label: &str) -> Option<Arc<Session>> {
        self.0
            .state()
            .current
            .as_ref()
            .filter(|session| session.label == label)
            .cloned()
    }
    /// The current session, if the caller is its own webview on its document.
    fn caller(&self, label: &str, document: bool) -> Result<Arc<Session>, String> {
        let session = self.by_label(label).filter(|_| document).ok_or(GONE)?;
        if self.is_current(&session) {
            Ok(session)
        } else {
            Err(GONE.into())
        }
    }
    fn vault(&self) -> Result<(Arc<Vault>, String), String> {
        self.0
            .custody
            .as_ref()
            .map(|(vault, namespace)| (vault.clone(), namespace.clone()))
            .map_err(Clone::clone)
    }
    fn permit(&self) -> Result<Permit, String> {
        let mut workers = self.0.workers.lock().unwrap_or_else(|e| e.into_inner());
        if *workers >= WORKERS {
            return Err(BUSY.into());
        }
        *workers += 1;
        Ok(Permit(self.0.clone()))
    }
    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, String> {
        let permit = self.permit()?;
        self.spawn(permit, work).await
    }
    /// Run `work` on a blocking thread that owns `permit`. Past the deadline
    /// the caller gets a fixed answer; the worker keeps everything it holds.
    async fn spawn<T: Send + 'static>(
        &self,
        permit: Permit,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, String> {
        let task = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            work()
        });
        match tokio::time::timeout(self.0.deadline, task).await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(_)) => Err(FAILED.into()),
            Err(_) => Err(LATE.into()),
        }
    }
}
/// A running credential request's ticket, worker permit and vault. Whoever
/// holds it is the request's work; dropping it ends the request.
pub(crate) struct Live {
    owner: HostSecrets,
    ticket: Arc<Ticket>,
    vault: Arc<Vault>,
    namespace: String,
    _permit: Permit,
}
/// A saved credential with the read locks it holds while in use, and the
/// release it was read for.
pub(crate) struct Credential {
    pub(crate) target: CredentialTarget,
    pub(crate) lease: Retained,
}
impl Live {
    pub(crate) fn viewer(&self) -> &str {
        &self.ticket.viewer
    }
    /// Run `work` on a blocking thread that takes this request along and
    /// gives it back; a caller that stops waiting leaves both running.
    pub(crate) async fn on_worker<T: Send + 'static>(
        self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<(Live, T), String> {
        tauri::async_runtime::spawn_blocking(move || {
            let result = work();
            (self, result)
        })
        .await
        .map_err(|_| FAILED.to_owned())
    }
    /// Read `slot` of plugin `id` at `revision` for this request's identity,
    /// checking `allowed` against the declared slot before any key is read,
    /// and checking that the release still stands after.
    pub(crate) async fn read(
        self,
        manager: Manager,
        id: String,
        revision: String,
        slot: String,
        allowed: impl FnOnce(&SecretSlot) -> Result<(), String> + Send + 'static,
    ) -> Result<(Live, Result<Credential, String>), String> {
        let (vault, namespace, viewer) = (
            self.vault.clone(),
            self.namespace.clone(),
            self.ticket.viewer.clone(),
        );
        self.on_worker(move || {
            let target = manager
                .credential_target(&id, &revision, &slot, &viewer)
                .map_err(|_| UNUSABLE.to_owned())?;
            allowed(&target.slot)?;
            let lease = vault
                .read_retained(&viewer, &namespace, &target.id, &target.slot)
                .map_err(read_error)?;
            manager
                .credential_current(&target, &viewer)
                .map_err(|_| UNUSABLE.to_owned())?;
            Ok(Credential { target, lease })
        })
        .await
    }
    /// The request's handoff: `send` runs under the state gate, only while
    /// this request is unretired, its page and identity current and its
    /// deadline not past. Retirement first means nothing is sent.
    pub(crate) fn issue<T>(
        &self,
        identity: &IdentityHost,
        deadline: tokio::time::Instant,
        send: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _state = self.current(identity, deadline)?;
        let sent = send()?;
        self.ticket.issued.store(true, Ordering::SeqCst);
        Ok(sent)
    }
    /// Whether the answer may still be delivered, decided under the gate.
    pub(crate) fn deliver(
        &self,
        identity: &IdentityHost,
        deadline: tokio::time::Instant,
    ) -> Result<(), String> {
        self.current(identity, deadline).map(drop)
    }
    fn current(
        &self,
        identity: &IdentityHost,
        deadline: tokio::time::Instant,
    ) -> Result<MutexGuard<'_, State>, String> {
        let state = self.owner.0.state();
        if state.stopped
            || state.paused > 0
            || state.page != self.ticket.page
            || self.ticket.retired.load(Ordering::SeqCst)
            || self
                .owner
                .owns_viewer(&self.ticket.viewer, identity)
                .is_err()
        {
            return Err(RETIRED.into());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(LATE_REQUEST.into());
        }
        Ok(state)
    }
}
impl Drop for Live {
    fn drop(&mut self) {
        let mut state = self.owner.0.state();
        state.requests.retain(|t| !Arc::ptr_eq(t, &self.ticket));
    }
}
/// The caller's hold on a request: stopping waiting retires it.
pub(crate) struct Waiter(HostSecrets, Arc<Ticket>);
impl Waiter {
    /// Stops waiting: retires the request and says whether it was already
    /// handed to the network. Taken under the issuance gate, so a handoff
    /// either happened before this or never will.
    pub(crate) fn settle(&self) -> bool {
        let _state = self.0 .0.state();
        self.1.retired.store(true, Ordering::SeqCst);
        self.1.issued.load(Ordering::SeqCst)
    }
}
impl Drop for Waiter {
    fn drop(&mut self) {
        let _state = self.0 .0.state();
        self.1.retired.store(true, Ordering::SeqCst);
    }
}
fn read_error(error: secret_vault::Error) -> String {
    match error {
        secret_vault::Error::Missing => MISSING.into(),
        error @ (secret_vault::Error::Busy
        | secret_vault::Error::SigningOut
        | secret_vault::Error::Stale) => error.to_string(),
        _ => UNREADABLE_REQUEST.into(),
    }
}

impl Owner {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// A failed save, and whether the same form may try again.
struct Failure {
    message: String,
    retry: bool,
}

fn token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| UNAVAILABLE.to_owned())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Whether `url` is the built entry document, exactly.
pub(crate) fn is_document(url: &url::Url) -> bool {
    let local = if cfg!(windows) {
        matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost")
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    };
    local
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == DOCUMENT
        && url.query().is_none()
        && url.fragment().is_none()
}

pub(crate) fn is_entry(label: &str) -> bool {
    label.starts_with(LABEL_PREFIX)
}

fn require_main<R: Runtime>(webview: &Webview<R>) -> Result<(), String> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("Saved plugin credentials are managed from Buzz's main window".into())
    }
}
fn document<R: Runtime>(webview: &Webview<R>) -> bool {
    webview.url().is_ok_and(|url| is_document(&url))
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_status<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
) -> Result<SlotState, String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    secrets.status(manager, &identity, id, revision, slot).await
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_open_entry<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
) -> Result<(), String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    let app = webview.app_handle().clone();
    let session = match secrets.open(manager, &identity, id, revision, slot).await? {
        Opened::Existing(label) => {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.set_focus();
            }
            return Ok(());
        }
        Opened::New(session) => session,
    };
    let window = match build_window(&app, &session) {
        Ok(window) => window,
        Err(error) => {
            secrets.end(&session);
            return Err(error);
        }
    };
    let closing = window.clone();
    let main = app.get_webview_window("main");
    secrets.on_close(&session, move || {
        let _ = closing.destroy();
        if let Some(main) = main.filter(|main| main.is_visible().unwrap_or(false)) {
            let _ = main.set_focus();
        }
    });
    secrets.ready(&session, private(&window).await)?;
    window.show().map_err(|_| GONE.to_owned())?;
    let _ = window.set_focus();
    Ok(())
}

fn build_window<R: Runtime>(
    app: &tauri::AppHandle<R>,
    session: &Session,
) -> Result<tauri::WebviewWindow<R>, String> {
    WebviewWindowBuilder::new(
        app,
        session.label(),
        WebviewUrl::App("secret-entry.html".into()),
    )
    .title("Save credential — Buzz")
    .inner_size(440.0, 460.0)
    .resizable(false)
    .center()
    .visible(false)
    .incognito(true)
    .devtools(false)
    .disable_drag_drop_handler()
    .on_navigation(is_document)
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .on_download(|_, _| false)
    .on_web_resource_request(|request, response| entry_response(request.uri().path(), response))
    .build()
    .map_err(|_| "Couldn't open the credential form".to_owned())
}

/// The entry document gets its own restrictive policy in place of the app's.
/// Tauri serves index.html for a missing asset, so a build without the entry
/// document serves nothing rather than the main app under the entry label.
pub(crate) fn entry_response(
    path: &str,
    response: &mut tauri::http::Response<std::borrow::Cow<'static, [u8]>>,
) {
    if path != DOCUMENT {
        return;
    }
    response.headers_mut().insert(
        tauri::http::header::CONTENT_SECURITY_POLICY,
        tauri::http::HeaderValue::from_static(ENTRY_POLICY),
    );
    let marker = br#"name="buzz-document" content="secret-entry""#;
    if !response
        .body()
        .windows(marker.len())
        .any(|window| window == marker)
    {
        *response.status_mut() = tauri::http::StatusCode::NOT_FOUND;
        *response.body_mut() = std::borrow::Cow::Borrowed(&[]);
    }
}

/// Wry honors a private profile on WebView2 101.0.1210.39 and later, and
/// silently ignores it before; check rather than trust the request.
#[cfg(windows)]
async fn private<R: Runtime>(window: &tauri::WebviewWindow<R>) -> bool {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let probed = window.with_webview(move |webview| {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_13;
        use windows_core::Interface;
        let private = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.cast::<ICoreWebView2_13>())
                .and_then(|core| core.Profile())
                .and_then(|profile| {
                    let mut private = windows_core::BOOL::default();
                    profile.IsInPrivateModeEnabled(&mut private)?;
                    Ok(private.as_bool())
                })
        };
        let _ = sender.send(private.unwrap_or(false));
    });
    probed.is_ok() && receiver.await.unwrap_or(false)
}
/// WKWebView and WebKitGTK give an incognito webview its own
/// non-persistent store.
#[cfg(not(windows))]
async fn private<R: Runtime>(_window: &tauri::WebviewWindow<R>) -> bool {
    true
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_clear<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
) -> Result<(), String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    secrets.clear(manager, &identity, id, revision, slot).await
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_reset<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    identity: tauri::State<'_, IdentityHost>,
) -> Result<(), String> {
    require_main(&webview)?;
    secrets.reset(&identity).await
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_entry_context<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    identity: tauri::State<'_, IdentityHost>,
) -> Result<Context, String> {
    secrets
        .context(&identity, webview.label(), document(&webview))
        .await
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_submit<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    token: String,
    value: String,
) -> Result<(), String> {
    let value = Zeroizing::new(value);
    let manager = manager.0.clone()?;
    secrets
        .submit(
            manager,
            &identity,
            webview.label(),
            document(&webview),
            &token,
            value,
        )
        .await
}

#[tauri::command]
pub(crate) fn plugin_host_secret_cancel<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    token: String,
) -> Result<(), String> {
    secrets.cancel(webview.label(), document(&webview), &token)
}
