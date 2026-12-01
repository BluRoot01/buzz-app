// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { UiContextService } from "./ui-context";

const roots: Context[] = [];

function setup() {
  const root = new Context();
  roots.push(root);
  const service = new UiContextService(root);
  return { root, service };
}

afterEach(async () => {
  document.body.innerHTML = "";
  while (roots.length > 0) await roots.pop()?.fiber.dispose();
});

const flushMutations = () =>
  new Promise<void>((resolve) =>
    setTimeout(() => requestAnimationFrame(() => resolve()), 0),
  );

describe("UiContextService", () => {
  it("reports modalOpen, menuOpen, suggestionOpen, and activePane", () => {
    const { service } = setup();
    expect(service.snapshot()).toEqual({
      modalOpen: false,
      menuOpen: false,
      suggestionOpen: false,
      activePane: "other",
    });

    document.body.innerHTML = `
      <aside id="shell-navigation"><button id="nav-btn">General</button></aside>
      <div data-main-workspace><button id="main-btn">Main</button></div>
      <div data-panel-workspace><button id="side-btn">Side</button></div>
    `;

    (document.getElementById("nav-btn") as HTMLButtonElement).focus();
    expect(service.snapshot().activePane).toBe("sidebar");

    (document.getElementById("main-btn") as HTMLButtonElement).focus();
    expect(service.snapshot().activePane).toBe("main");

    (document.getElementById("side-btn") as HTMLButtonElement).focus();
    expect(service.snapshot().activePane).toBe("side");

    // Modal open and closing animation
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    expect(service.snapshot().modalOpen).toBe(true);

    dialog.setAttribute("data-ending-style", "");
    expect(service.snapshot().modalOpen).toBe(false);
    dialog.remove();

    // Base UI portal menu
    const portal = document.createElement("div");
    portal.setAttribute("data-base-ui-portal", "");
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.setAttribute("data-open", "");
    portal.append(menu);
    document.body.append(portal);
    expect(service.snapshot().menuOpen).toBe(true);

    menu.removeAttribute("data-open");
    menu.setAttribute("data-closed", "");
    expect(service.snapshot().menuOpen).toBe(false);
    portal.remove();

    // Composer suggestion listbox
    const suggestions = document.createElement("div");
    suggestions.setAttribute("role", "listbox");
    suggestions.setAttribute("aria-label", "Mention suggestions");
    document.body.append(suggestions);
    expect(service.snapshot().suggestionOpen).toBe(true);
    suggestions.remove();
    expect(service.snapshot().suggestionOpen).toBe(false);
  });

  it("notifies subscribers on state changes and cleans up when a plugin stops", async () => {
    const { root } = setup();
    const listener = vi.fn();
    const fork = root
      .extend({ pluginOwner: { id: "example.vim", revision: "one" } })
      .plugin({
        inject: ["uiContext"],
        apply(ctx) {
          ctx.uiContext.subscribe(listener);
        },
      });
    await fork.await();

    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    await flushMutations();
    expect(listener).toHaveBeenCalledTimes(1);

    // Unrelated DOM change does not fire subscriber.
    const note = document.createElement("span");
    document.body.append(note);
    await flushMutations();
    expect(listener).toHaveBeenCalledTimes(1);

    // Stopping the plugin unsubscribes automatically.
    await fork.dispose();
    dialog.remove();
    await flushMutations();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("still notifies subscribers after an eager snapshot() read and isolates throwing listeners", async () => {
    const { service } = setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = vi.fn(() => {
      throw new Error("boom");
    });
    const healthy = vi.fn();
    service.subscribe(broken);
    service.subscribe(healthy);

    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    // Reading snapshot() before MutationObserver fires must not swallow the notification.
    expect(service.snapshot().modalOpen).toBe(true);
    await flushMutations();

    expect(broken).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
