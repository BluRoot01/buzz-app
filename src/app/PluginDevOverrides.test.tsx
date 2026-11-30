// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PluginManager } from "../plugins/manager";
import type { Catalog, PluginInfo } from "../plugins/types";
import { PluginDevOverrides } from "./PluginDevOverrides";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

const devPlugin = (
  overrides: Partial<NonNullable<PluginInfo["devOverride"]>> = {},
): PluginInfo => {
  const now = Math.floor(Date.now() / 1000);
  return {
    manifest: { id: "example.notes", name: "Notes", apiVersion: 1 },
    source: "external",
    enabled: true,
    revision: "dev1",
    previous: "rel1",
    reloadable: true,
    updateSource: { root: "/src/notes", path: "dist" },
    error: null,
    devOverride: {
      releaseRevision: "rel1",
      releaseSource: {
        url: "https://plugins.example/notes.json",
        sha256: "a".repeat(64),
      },
      startedAt: now - 600,
      lastActivity: now - 600,
      expiresAt: now + 6600,
      ...overrides,
    },
  };
};

const catalog = (plugins: PluginInfo[]): Catalog => ({
  profile: "test",
  location: "test",
  plugins,
});

it("renders nothing when no plugin is in dev mode", () => {
  const plugins = { change: vi.fn() } as unknown as PluginManager;
  const { container } = render(
    <PluginDevOverrides plugins={plugins} catalog={catalog([])} busy={false} />,
  );
  expect(container).toBeEmptyDOMElement();
});

it("lists plugins in dev mode and triggers extend-dev and restore-dev", () => {
  const change = vi.fn(async () => true);
  const plugins = { change } as unknown as PluginManager;
  render(
    <PluginDevOverrides
      plugins={plugins}
      catalog={catalog([devPlugin()])}
      busy={false}
    />,
  );
  expect(screen.getByRole("region", { name: "Dev mode" })).toBeInTheDocument();
  expect(screen.getByText(/\/src\/notes\/dist/)).toBeInTheDocument();
  fireEvent.click(
    screen.getByRole("button", { name: "Keep developing Notes" }),
  );
  expect(change).toHaveBeenCalledWith("extend-dev", "example.notes");
  fireEvent.click(
    screen.getByRole("button", { name: "Restore Notes release" }),
  );
  expect(change).toHaveBeenCalledWith("restore-dev", "example.notes");
});

it("disables Keep developing once the 24-hour cap is reached", () => {
  const now = Math.floor(Date.now() / 1000);
  const startedAt = now - 23 * 3600;
  const plugins = { change: vi.fn() } as unknown as PluginManager;
  render(
    <PluginDevOverrides
      plugins={plugins}
      catalog={catalog([
        devPlugin({
          startedAt,
          lastActivity: now,
          expiresAt: startedAt + 24 * 3600,
        }),
      ])}
      busy={false}
    />,
  );
  expect(
    screen.getByRole("button", { name: "Keep developing Notes" }),
  ).toBeDisabled();
});
