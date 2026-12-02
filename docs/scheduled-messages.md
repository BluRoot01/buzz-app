# Scheduled messages

On the web, enable **Scheduled messages** in **Settings → Manage plugins**.
On desktop, choose **Add** in the same settings, review the package from
[buzz-plugins](https://github.com/block/buzz-plugins/tree/main/scheduled-messages),
and install it. The arrow beside **Send** appears in a community whose relay
advertises `buzz-scheduled-messages-v1`. Choose a preset or a custom local
time within 120 days. The draft clears after the relay confirms acceptance.
Attachments finish uploading before submission, and a newer draft is kept.

Open **Scheduled** from the sidebar or choose **View scheduled messages** from
the Send menu. In an embedded conversation, the queue can open in a dialog.
Edit a message to keep its send time, change the time, or cancel delivery.
If the send time passes while you edit, choose a new time and save it with
your changes. **Move to drafts** saves a draft on this device after the relay
confirms cancellation. An existing draft at that destination stays in place.

If the composer cannot confirm a schedule that reserves its current draft,
use **Retry scheduling** to repeat the exact request. Other interrupted
changes are recoverable from **Scheduled** after enabling the plugin again.
A refused schedule keeps the draft. Scheduling a draft and moving a message
to drafts require a window with Web Locks. Composer chips, model or effort
overrides, special media targets, and agent invocation settings can be
handled by ordinary Send.

Mobile includes scheduling in the app when its relay supports scheduled
delivery. See the protocol's mobile instructions for that client.

The session's `scheduledMessages` service prepares ordinary kind:9 messages
through the existing message builder. A native or browser-host signer signs the
exact approved event with its future `created_at`; the plugin receives no keys.
The native URL allowlist and broker use the fixed `/scheduled-messages` POST
route, authenticated with ordinary NIP-98 admission. Signing and requests are
revoked when the session closes. Scheduling continues on the relay after that.

The relay owns revisions, timestamps and delivery state. Buzz saves the signed
request before contacting the relay, so an interrupted create or update can
retry the same UUID, signed event and expected revision after restart. Stale
revisions fail visibly. A failed delivery stays
visible for review. Older relays continue to support ordinary Send.

The relay implementation and mandatory two-phase enablement procedure are in
[block/buzz's scheduled-message protocol](https://github.com/block/buzz/blob/main/docs/scheduled-messages.md).
Do not enable during a mixed-version relay rollout. Pending messages retain their
selected event timestamps if an outage delays delivery.

For isolated end-to-end verification, start a local relay with scheduling enabled
and run `BUZZ_SCHEDULED_TEST_RELAY=http://127.0.0.1:3000 pnpm exec vitest run
src/features/relay/scheduled-messages.live.test.ts`. This test refuses remote
hosts and uses fictional random identities. Browser fixtures additionally cover
the date dialog, invalid time, refusal, retry and draft preservation in Chromium
and WebKit. The desktop plugin importer is covered independently by the native plugin manager’s tests.
