import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SavedCredentials,
  SecretSlot,
  SecretStatus,
} from "../features/host/secrets";
import { CredentialEntryButton } from "../features/host/CredentialEntryButton";
import { AlertDialog } from "../shared/design-system/ui/AlertDialog";
import { Button } from "../shared/design-system/ui/Button";
import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import styles from "./Settings.module.css";

const STATE: Record<SecretStatus, string> = {
  saved: "Saved",
  missing: "Not set",
  unreadable: "Can’t be read",
};
type Row = Readonly<{ state?: SecretStatus; error?: string }>;
/** One shown plugin's status checks; `current` ends with it. */
type Pass = { current: boolean; running: boolean; again: boolean };

function failure(reason: unknown) {
  return typeof reason === "string"
    ? reason
    : "Saved plugin credentials are unavailable";
}

/** A plugin's declared credentials: whether each is saved, and Set, Replace,
 * Clear or Reset. Values are entered only in native's own form. */
export function PluginCredentials({
  id,
  revision,
  slots,
  credentials,
  reveal,
  onRevealed,
}: {
  id: string;
  revision: string;
  slots: readonly SecretSlot[];
  credentials: SavedCredentials;
  /** A slot a link asked to show, once. */
  reveal?: string | undefined;
  onRevealed(): void;
}) {
  const [rows, setRows] = useState<Readonly<Record<string, Row>>>({});
  const [working, setWorking] = useState<string>();
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetError, setResetError] = useState<string>();
  const pass = useRef<Pass>(undefined);
  const slotIds = slots.map((slot) => slot.id).join("\n");

  // One slot at a time, so Settings never crowds out native's few workers;
  // a refresh asked for mid-pass runs once more after it.
  const refresh = useCallback(() => {
    const run = pass.current;
    if (!run?.current) return;
    if (run.running) {
      run.again = true;
      return;
    }
    run.running = true;
    void (async () => {
      do {
        run.again = false;
        for (const slot of slotIds.split("\n")) {
          let row: Row;
          try {
            row = { state: await credentials.status({ id, revision, slot }) };
          } catch (reason) {
            row = { error: failure(reason) };
          }
          if (!run.current) return;
          setRows((rows) => ({ ...rows, [slot]: row }));
        }
      } while (run.again);
      run.running = false;
    })();
  }, [credentials, id, revision, slotIds]);

  useEffect(() => {
    const run: Pass = { current: true, running: false, again: false };
    pass.current = run;
    setRows({});
    refresh();
    // The native form is its own window; coming back refreshes what it saved.
    window.addEventListener("focus", refresh);
    return () => {
      run.current = false;
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);

  /** `slot` is where a failure shows; without one it is Reset's. */
  const act = async (
    key: string,
    slot: string | undefined,
    action: () => Promise<void>,
  ) => {
    setWorking(key);
    setResetError(undefined);
    try {
      await action();
    } catch (reason) {
      const error = failure(reason);
      if (slot === undefined) setResetError(error);
      else setRows((rows) => ({ ...rows, [slot]: { ...rows[slot], error } }));
      return;
    } finally {
      setWorking(undefined);
    }
    refresh();
  };

  const revealed = useRef<HTMLDivElement>(null);
  const revealedRow = reveal ? rows[reveal] : undefined;
  useEffect(() => {
    if (!reveal) return;
    // A slot the plugin no longer declares is ignored; a declared one is
    // shown once its row has loaded, focusing its action.
    if (slots.some((slot) => slot.id === reveal)) {
      if (!revealedRow) return;
      revealed.current?.scrollIntoView?.({ block: "nearest" });
      revealed.current?.querySelector("button")?.focus({ preventScroll: true });
    }
    onRevealed();
  }, [reveal, revealedRow, slots, onRevealed]);

  const unreadable = slots.some(
    (slot) => rows[slot.id]?.state === "unreadable",
  );
  return (
    <section
      className={styles.pluginAsideSection}
      aria-labelledby="plugin-credentials-title"
    >
      <h3 id="plugin-credentials-title">Credentials</h3>
      <SettingsGroup>
        {slots.map((slot) => {
          const row = rows[slot.id];
          const target = { id, revision, slot: slot.id };
          return (
            <div key={slot.id} ref={slot.id === reveal ? revealed : undefined}>
              <PreferenceRow
                title={slot.label}
                subtitle={
                  row?.error ?? (row?.state ? STATE[row.state] : "Checking…")
                }
                trailing={
                  row?.state && row.state !== "unreadable" ? (
                    <div className="flex gap-2">
                      {row.state === "saved" && (
                        <Button
                          size="sm"
                          disabled={!!working}
                          loading={working === `clear:${slot.id}`}
                          aria-label={`Clear ${slot.label}`}
                          onClick={() =>
                            void act(`clear:${slot.id}`, slot.id, () =>
                              credentials.clear(target),
                            )
                          }
                        >
                          Clear
                        </Button>
                      )}
                      <CredentialEntryButton
                        size="sm"
                        disabled={!!working}
                        aria-label={`${row.state === "saved" ? "Replace" : "Set"} ${slot.label}`}
                        onActivate={() =>
                          act(`open:${slot.id}`, slot.id, () =>
                            credentials.open(target),
                          )
                        }
                      >
                        {row.state === "saved" ? "Replace" : "Set"}
                      </CredentialEntryButton>
                    </div>
                  ) : row?.error && !row.state ? (
                    <Button size="sm" disabled={!!working} onClick={refresh}>
                      Try again
                    </Button>
                  ) : null
                }
              />
            </div>
          );
        })}
      </SettingsGroup>
      {(unreadable || resetError) && (
        <div className="flex flex-col items-start gap-2">
          {resetError && (
            <p role="alert" className="m-0 text-body-sm text-secondary">
              {resetError}
            </p>
          )}
          <Button
            size="sm"
            variant="destructive"
            disabled={!!working}
            onClick={() => setConfirmReset(true)}
          >
            Reset saved credentials
          </Button>
        </div>
      )}
      {confirmReset && (
        <AlertDialog
          title="Reset saved credentials?"
          description="Deletes this identity’s saved plugin credentials across its profiles in this build of Buzz. Other identities keep theirs."
          pending={working === "reset"}
          onClose={() => setConfirmReset(false)}
          actions={
            <>
              <Button
                disabled={working === "reset"}
                onClick={() => setConfirmReset(false)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                loading={working === "reset"}
                onClick={() =>
                  void act("reset", undefined, credentials.reset).then(() =>
                    setConfirmReset(false),
                  )
                }
              >
                Reset
              </Button>
            </>
          }
        />
      )}
    </section>
  );
}
