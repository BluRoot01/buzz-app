# Scheduled messages

When the relay advertises `buzz-scheduled-messages-v1`, the composer shows an
arrow beside Send. Choose tomorrow at 9 AM, Monday at 9 AM or a custom local time
within 120 days. Confirm the timezone and full date before scheduling. The draft
clears only after relay acceptance; a concurrently edited draft stays intact.
Attachments finish uploading before the queue accepts the message.

Open **View scheduled messages** from the Send menu. When the bundled
**Drafts & sent** page is enabled, this opens its **Scheduled** tab. Scheduled
also opens in a dialog from the Send menu. Edit a message to keep its send time,
choose a different time, or cancel delivery. If the time expires during an
edit, pick a new time in the editor and save your changes together. **Move to drafts** saves a local
draft after the relay confirms cancellation. An existing draft at the
destination stays in place. The queue shows how to recover a move or other
change if the connection drops. Messages with composer chips can be sent
immediately. Model or effort overrides, special media targets and agent
invocation settings need to be removed before scheduling. A refused schedule
leaves the draft in the composer. A window without Web Locks cannot schedule
a composer draft or move a scheduled message to drafts. Ordinary Send remains available.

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
visible for review. Queue support is absent on older relays, so the composer
keeps its ordinary sending behavior there.

The relay implementation and mandatory two-phase enablement procedure are in
[block/buzz's scheduled-message protocol](https://github.com/block/buzz/blob/main/docs/scheduled-messages.md).
Do not enable during a mixed-version relay rollout. Pending messages retain their
selected event timestamps if an outage delays delivery.

For isolated end-to-end verification, start a local relay with scheduling enabled
and run `BUZZ_SCHEDULED_TEST_RELAY=http://127.0.0.1:3000 pnpm exec vitest run
src/features/relay/scheduled-messages.live.test.ts`. This test refuses remote
hosts and uses fictional random identities. Browser fixtures additionally cover
the date dialog, invalid time, refusal, retry and draft preservation in Chromium
and WebKit. Native runtime behavior still requires human testing before release.
