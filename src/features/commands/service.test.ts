// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { CommandsService } from "./service";

const roots: Context[] = [];

function setup() {
  const root = new Context();
  roots.push(root);
  const service = new CommandsService(root);
  return { root, service };
}

afterEach(async () => {
  document.body.innerHTML = "";
  while (roots.length > 0) await roots.pop()?.fiber.dispose();
});

describe("CommandsService", () => {
  it("exposes only forPlugins commands to plugins, while host can run any", () => {
    const { root, service } = setup();
    const publicRun = vi.fn();
    const internalRun = vi.fn();
    service.registerHost({
      id: "search.global",
      title: "Search Buzz",
      forPlugins: true,
      run: publicRun,
    });
    service.registerHost({
      id: "host.internal",
      title: "Internal",
      run: internalRun,
    });

    const pluginCtx = root.extend({
      pluginOwner: { id: "example.vim", revision: "one" },
    });

    expect(pluginCtx.commands.ids()).toEqual(["search.global"]);
    expect(pluginCtx.commands.canRun("search.global")).toBe(true);
    expect(pluginCtx.commands.canRun("host.internal")).toBe(false);
    expect(pluginCtx.commands.run("host.internal")).toBe(false);
    expect(internalRun).not.toHaveBeenCalled();

    expect(pluginCtx.commands.run("search.global")).toBe(true);
    expect(publicRun).toHaveBeenCalledTimes(1);

    expect(service.ids()).toEqual(["search.global", "host.internal"]);
    expect(service.run("host.internal")).toBe(true);
    expect(internalRun).toHaveBeenCalledTimes(1);
  });

  it("gates commands through the unified modalOpen check", () => {
    const { root, service } = setup();
    const ordinary = vi.fn();
    const inModal = vi.fn();
    const inVisit = vi.fn();
    service.registerHost({
      id: "ordinary",
      title: "Ordinary",
      forPlugins: true,
      run: ordinary,
    });
    service.registerHost({
      id: "in.modal",
      title: "In modal",
      forPlugins: true,
      allowInModal: true,
      run: inModal,
    });
    service.registerHost({
      id: "in.visit",
      title: "In visit",
      forPlugins: true,
      allowInVisit: true,
      run: inVisit,
    });

    const pluginCtx = root.extend({
      pluginOwner: { id: "example.vim", revision: "one" },
    });

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);

    expect(pluginCtx.commands.canRun("ordinary")).toBe(false);
    expect(pluginCtx.commands.run("ordinary")).toBe(false);
    expect(pluginCtx.commands.run("in.visit")).toBe(false);
    expect(pluginCtx.commands.run("in.modal")).toBe(true);
    expect(inModal).toHaveBeenCalledTimes(1);

    // Navigation-visit dialogs allow allowInVisit commands unless covered by a popup.
    dialog.setAttribute("data-navigation-visit", "");
    expect(pluginCtx.commands.run("in.visit")).toBe(true);
    expect(inVisit).toHaveBeenCalledTimes(1);

    const portal = document.createElement("div");
    portal.setAttribute("data-base-ui-portal", "");
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.setAttribute("data-open", "");
    portal.append(menu);
    document.body.append(portal);

    expect(pluginCtx.commands.run("in.visit")).toBe(false);
    expect(inVisit).toHaveBeenCalledTimes(1);
  });

  it("respects when predicates, catches failures, and unregisters cleanly", () => {
    const { service } = setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let ready = false;
    const run = vi.fn();
    const remove = service.registerHost({
      id: "settings.open",
      title: "Open Settings",
      forPlugins: true,
      when: () => ready,
      run,
    });

    expect(service.canRun("settings.open")).toBe(false);
    expect(service.run("settings.open")).toBe(false);

    ready = true;
    expect(service.canRun("settings.open")).toBe(true);
    expect(service.run("settings.open")).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);

    expect(() =>
      service.registerHost({
        id: "settings.open",
        title: "Duplicate",
        run: () => {},
      }),
    ).toThrow(/already registered/);

    service.registerHost({
      id: "throws.when",
      title: "Throws in when",
      forPlugins: true,
      when: () => {
        throw new Error("boom");
      },
      run: () => {},
    });
    expect(service.canRun("throws.when")).toBe(false);

    remove();
    expect(service.canRun("settings.open")).toBe(false);
    error.mockRestore();
  });
});
