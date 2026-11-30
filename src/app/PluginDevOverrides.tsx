import { useEffect, useState } from "react";
import type { PluginManager } from "../plugins/manager";
import type { Catalog, PluginInfo } from "../plugins/types";
import { Button } from "../shared/design-system/ui/Button";
import { InlineHeader } from "../shared/design-system/ui/Header";
import { PreferenceRow } from "../shared/design-system/ui/PreferenceRow";
import { SettingsGroup } from "../shared/design-system/ui/SettingsGroup";
import styles from "./Settings.module.css";

const DEV_OVERRIDE_MAX_SECS = 24 * 60 * 60;

function formatSource(source: PluginInfo["updateSource"]): string {
  if (!source) return "saved release";
  if ("url" in source) return source.url;
  if ("repository" in source)
    return source.path && source.path !== "."
      ? `${source.repository} (${source.path})`
      : source.repository;
  return source.path && source.path !== "."
    ? `${source.root}/${source.path}`
    : source.root;
}

function formatRemaining(expiresAt: number, nowSec: number): string {
  const seconds = Math.max(0, expiresAt - nowSec);
  if (seconds < 60) return "less than 1 min";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours} h ${minutes} min` : `${minutes} min`;
}

/** Installed plugins temporarily running from a local folder build. Each keeps
 * its saved release for one-click restore and reverts automatically after 2h
 * idle or 24h max. */
export function PluginDevOverrides({
  plugins,
  catalog,
  busy,
}: {
  plugins: PluginManager;
  catalog: Catalog;
  busy: boolean;
}) {
  const active = catalog.plugins.filter((plugin) =>
    Boolean(plugin.devOverride),
  );
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (active.length === 0) return;
    const timer = setInterval(
      () => setNowSec(Math.floor(Date.now() / 1000)),
      30_000,
    );
    return () => clearInterval(timer);
  }, [active.length]);

  if (active.length === 0) return null;

  return (
    <section
      aria-labelledby="plugin-dev-overrides-title"
      className={styles.pluginCoreSection}
    >
      <InlineHeader id="plugin-dev-overrides-title" title="Dev mode" />
      <SettingsGroup>
        {active.map((plugin) => {
          const dev = plugin.devOverride;
          if (!dev) return null;
          const maxAt = dev.startedAt + DEV_OVERRIDE_MAX_SECS;
          const atMaxCap = dev.expiresAt >= maxAt;
          const folder = formatSource(plugin.updateSource);
          const release = formatSource(dev.releaseSource);
          return (
            <PreferenceRow
              key={plugin.manifest.id}
              title={plugin.manifest.name}
              subtitle={`${folder} · Reverts in ${formatRemaining(dev.expiresAt, nowSec)} · Release: ${release}`}
              trailing={
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="subtle"
                    disabled={busy || atMaxCap}
                    aria-label={`Keep developing ${plugin.manifest.name}`}
                    onClick={() =>
                      void plugins.change("extend-dev", plugin.manifest.id)
                    }
                  >
                    Keep developing
                  </Button>
                  <Button
                    size="sm"
                    variant="prominent"
                    disabled={busy}
                    aria-label={`Restore ${plugin.manifest.name} release`}
                    onClick={() =>
                      void plugins.change("restore-dev", plugin.manifest.id)
                    }
                  >
                    Back to release
                  </Button>
                </div>
              }
            />
          );
        })}
      </SettingsGroup>
    </section>
  );
}
