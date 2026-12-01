import { useToastNotification } from "../../shared/design-system/ui/Toast";
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { ManagedProfile } from "../../features/profiles/managed-profile";
import type { RelaySession } from "../../features/relay/session";
import { writeClipboardText } from "../../shared/clipboard";
import {
  QuoteIcon,
  CopyIcon,
  CheckIcon,
  InfoIcon,
  AtIcon,
  EnvelopeIcon,
  HashIcon,
} from "../../shared/design-system/icons";
import {
  abbreviatedPublicKey,
  typedPublicKey,
} from "../../shared/identity/public-key";
import { avatarMedia } from "../../shared/avatar-source";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { resolveProviderProfile } from "./provider-profile";
import { ProviderProfileRow } from "./ProviderProfileRow";
import {
  ProfileLocationPreview,
  ProfileTimeRows,
} from "./ProfileLocationPreview";
import styles from "./ProfileInfoBento.module.css";
import { InlineHeader } from "../../shared/design-system/ui/Header";

// Representative map centres shared with the mobile directory layout.
const directoryCentres: Record<
  string,
  { latitude: number; longitude: number }
> = {
  "san francisco": { latitude: 37.7749, longitude: -122.4194 },
  "denver metro": { latitude: 39.7392, longitude: -104.9903 },
  "nyc metro": { latitude: 40.7128, longitude: -74.006 },
  "southern ca": { latitude: 34, longitude: -117.5 },
  "southern california": { latitude: 34, longitude: -117.5 },
};

function directoryCentre(location: string | undefined) {
  const parts = location
    ?.toLowerCase()
    .split(",")
    .map((part) => part.replace(/\s*\(remote\)\s*$/, "").trim())
    .filter((part) => part && part !== "remote");
  if (
    !parts?.[0] ||
    (parts.length > 1 &&
      !["us", "usa", "united states"].includes(parts.at(-1) ?? ""))
  )
    return;
  return Object.hasOwn(directoryCentres, parts[0])
    ? directoryCentres[parts[0]]
    : undefined;
}

// Material graphic_eq, the glyph used for pronunciation on mobile.
function PronunciationIcon() {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M7 18h2V6H7v12zm4 4h2V2h-2v20zM3 14h2v-4H3v4zm12 4h2V6h-2v12zm4-8v4h2v-4h-2z" />
    </svg>
  );
}

function LeadPhoto({
  username,
  session,
  name,
}: {
  username: string;
  session: RelaySession;
  name: string;
}) {
  const [resolved, setResolved] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    setResolved(undefined);
    void resolveProviderProfile(session, username, controller.signal)
      .then(async (pubkey) => {
        await session.profiles.ensure([pubkey], "background");
        if (!controller.signal.aborted) setResolved(pubkey);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [session, username]);
  const profile = useSyncExternalStore(session.profiles.subscribe, () =>
    resolved ? session.profiles.snapshot().get(resolved) : undefined,
  );
  const picture =
    profile?.verified?.status === "checked" &&
    profile.verified.username === username
      ? profile.picture
      : undefined;
  return (
    <span className={styles.leadPhoto}>
      <Avatar
        src={avatarMedia(picture, session.media)}
        alt=""
        fallback={name}
        size="fill"
      />
    </span>
  );
}

function CopyTile({
  label,
  value,
  displayValue = value,
  icon,
}: {
  label: string;
  value: string;
  displayValue?: string;
  icon: ReactNode;
}) {
  const notify = useToastNotification();
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
  useEffect(() => {
    if (status !== "copied") return;
    const timer = setTimeout(() => setStatus("idle"), 1500);
    return () => clearTimeout(timer);
  }, [status]);
  return (
    <button
      type="button"
      className={`${styles.tile} ${styles.copyTile}`}
      aria-label={`Copy ${label.toLowerCase()}`}
      onClick={() => {
        setStatus("idle");
        void writeClipboardText(value).then(
          () => {
            setStatus("copied");
            notify(`${label} copied`, "success");
          },
          () => setStatus("error"),
        );
      }}
    >
      <span className={styles.icon}>{icon}</span>
      <span className={styles.content}>
        <span className={styles.label}>
          <span className="text-body">{label}</span>
        </span>
        <span className={`${styles.value} text-body-sm`}>{displayValue}</span>
      </span>
      <span className={styles.copyAction}>
        <span
          className={status === "error" ? "text-caption" : "sr-only"}
          role="status"
        >
          {status === "copied"
            ? "Copied"
            : status === "error"
              ? "Copy failed — try again"
              : "Copy"}
        </span>
        <span
          className={styles.copyGlyph}
          data-copied={status === "copied"}
          aria-hidden="true"
        >
          <CopyIcon size={16} />
          <CheckIcon size={16} />
        </span>
      </span>
    </button>
  );
}

export function ProfileInfoBento({
  picture,
  managed,
  npub,
  username,
  about,
  timeZone,
  session,
  open,
}: {
  picture: string | undefined;
  managed: ManagedProfile;
  npub: string;
  username: string | undefined;
  about: string | undefined;
  timeZone: string | undefined;
  session: RelaySession;
  open: ((target: string) => unknown) | undefined;
}) {
  const fields = managed.fields;
  const isRosterField = (key: string) =>
    key === "lead" || key.startsWith("peer-") || key.startsWith("report-");
  const seenPeople = new Set<string>();
  const roster = fields
    .filter((field) => isRosterField(field.key))
    .sort((a, b) =>
      a.key === "lead"
        ? -1
        : b.key === "lead"
          ? 1
          : a.value.localeCompare(b.value),
    )
    .filter((field) => {
      if (!field.username) return true;
      if (seenPeople.has(field.username)) return false;
      seenPeople.add(field.username);
      return true;
    });
  const team = fields.find((field) => field.key === "team");
  const tenure = fields.find((field) => field.key === "tenure");
  const email = fields.find((field) => field.key === "email");
  const row = (label: string, value: string, icon: ReactNode) => (
    <div className={styles.tile}>
      {icon && <span className={styles.icon}>{icon}</span>}
      <div className={styles.content}>
        <div className={`${styles.label} text-body`}>{label}</div>
        <div className={`${styles.value} text-body-sm`}>{value}</div>
      </div>
    </div>
  );
  const extraFields = (section: "personal" | "team" | "location") =>
    fields
      .filter(
        (field) =>
          field.section === section &&
          !isRosterField(field.key) &&
          !["username", "team", "lead", "tenure", "email", "location"].includes(
            field.key,
          ),
      )
      .map((field) =>
        field.username && open ? (
          <ProviderProfileRow
            key={field.key}
            title={field.label}
            value={field.value}
            username={field.username}
            session={session}
            open={open}
          />
        ) : (
          <div key={field.key}>
            {row(
              field.label,
              field.value,
              section === "team" ? null : field.key === "pronouns" ? (
                <QuoteIcon size={24} />
              ) : field.key === "pronunciation" ? (
                <PronunciationIcon />
              ) : (
                <InfoIcon size={24} />
              ),
            )}
          </div>
        ),
      );
  const location =
    fields.find((field) => field.key === "location")?.value?.trim() ||
    managed.city?.trim();
  const locationFacts = extraFields("location");
  const coordinates =
    managed.coordinates ??
    directoryCentre(location) ??
    managed.region_coordinates;
  const remoteOnly =
    !coordinates &&
    [location, managed.city].some((value) =>
      value?.split(",").some((part) => part.trim().toLowerCase() === "remote"),
    );
  const hasOffice = !remoteOnly && Boolean(location || locationFacts.length);
  const zone = managed.timezone || timeZone;
  return (
    <section className={styles.grid} aria-label="Profile information">
      <section aria-label="About">
        <InlineHeader title="About" />
        {about && <p className="text-body">{about}</p>}
        <div className={styles.aboutFacts}>
          {email?.value && (
            <CopyTile
              key={email.value}
              label={email.label}
              value={email.value}
              icon={<EnvelopeIcon size={24} />}
            />
          )}
          {username && (
            <CopyTile
              label={
                fields.find((field) => field.key === "username")?.label ||
                "Username"
              }
              value={username}
              icon={<AtIcon size={24} />}
            />
          )}
          {extraFields("personal")}
          {!hasOffice && <ProfileTimeRows timeZone={zone} />}
        </div>
      </section>
      {hasOffice && (
        <section aria-label="Location">
          <InlineHeader title="Office Location" />
          {locationFacts.length > 0 && (
            <div className={styles.group}>{locationFacts}</div>
          )}
          <ProfileLocationPreview
            picture={picture}
            mapCaption
            city={managed.city}
            coordinates={coordinates}
            location={location}
            timeZone={zone}
          />
        </section>
      )}
      {(team ||
        roster.length > 0 ||
        tenure ||
        extraFields("team").length > 0) && (
        <section aria-label="Team">
          <InlineHeader title="Team" />
          <div className={styles.teamFacts}>
            {team && row(team.label, team.value, null)}
            {extraFields("team")}
            {tenure && row(tenure.label, tenure.value, null)}
          </div>
          {roster.length > 0 && (
            <section className={styles.roster} aria-label="Team members">
              {roster.map((person) => {
                const content = (
                  <>
                    {person.username && (
                      <LeadPhoto
                        name={person.value}
                        username={person.username}
                        session={session}
                      />
                    )}
                    <span className="text-body-sm">{person.value}</span>
                    {person.key === "lead" && (
                      <span className="text-caption">Lead</span>
                    )}
                  </>
                );
                return person.username && open ? (
                  <ProviderProfileRow
                    key={person.key}
                    title={person.label}
                    value={person.value}
                    username={person.username}
                    open={open}
                    session={session}
                    className={styles.person ?? ""}
                  >
                    {content}
                  </ProviderProfileRow>
                ) : (
                  <div key={person.key} className={styles.person}>
                    {content}
                  </div>
                );
              })}
            </section>
          )}
        </section>
      )}
      <section hidden className={styles.group} aria-label="Public key">
        <CopyTile
          key={npub}
          label="Public key"
          value={npub}
          displayValue={
            abbreviatedPublicKey(typedPublicKey(npub) ?? "", 5) ?? npub
          }
          icon={<HashIcon size={24} />}
        />
      </section>
    </section>
  );
}
