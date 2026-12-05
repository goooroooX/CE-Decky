import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const source = readFileSync("scripts/target_panel_read.py", "utf8");
// These expressions are shipped by the Python helper to the device's page.
const screen = source.match(/_SCREEN = r"""([\s\S]*?)"""/)![1];
const read = source.match(/_READ = """([\s\S]*?)"""/)![1]
  .replaceAll("\\\\", "\\").replace("%(depth)d", "12").replace("%(screen)s", screen);
const pressSource = source.match(/_PRESS = r"""([\s\S]*?)"""/)![1].replace("%(screen)s", screen);
const press = pressSource.replace("%(dry)s", "false");
// The same search a press makes, asked without pressing: what `--wait-enabled` runs.
const checking = (label: string, scope: string | null = null) => pressSource.replace("%(dry)s", "true")
  .replace("%(label)s", JSON.stringify(label)).replace("%(scope)s", JSON.stringify(scope));
const choose = source.match(/_CHOOSE = r"""([\s\S]*?)"""/)![1].replace("%(screen)s", screen);
const pressing = (label: string, scope: string | null = null) =>
  press.replace("%(label)s", JSON.stringify(label)).replace("%(scope)s", JSON.stringify(scope));
const choosing = (option: string) =>
  choose.replace("%(option)s", JSON.stringify(option)).replace("%(scope)s", "null");

afterEach(() => {
  document.body.innerHTML = "";
  Reflect.deleteProperty(document, "elementFromPoint");
  vi.restoreAllMocks();
});

// `front` is whatever the page says is on top at any point, and a control is
// pressed only where it is: a page that can name nothing on top presses nothing.
const layout = (front: Element | null) => {
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => front ?? document.body });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return this.hidden ? [] as unknown as DOMRectList : [new DOMRect()] as unknown as DOMRectList;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 100, 40));
};

describe("target panel reader's modal navigation", () => {
  it.each(["modal-actions", "table-code-footer"])("reads and presses the external %s", (id) => {
    document.body.innerHTML = `<main><div class="ce-decky-dense"><div data-testid="table-code-summary">Table</div></div>
      <div data-testid="${id}"><button>Back</button></div></main>`;
    const button = document.querySelector("button")!;
    layout(button);
    const click = vi.fn();
    button.addEventListener("click", click);
    const report = JSON.parse(window.eval(read));
    expect(report.surfaces[0].rows.find((row: { testid: string }) => row.testid === id).controls[0].label).toBe("Back");
    const expression = press.replace("%(label)s", JSON.stringify("Back")).replace("%(scope)s", JSON.stringify(id));
    expect(JSON.parse(window.eval(expression))).toMatchObject({ pressed: true, where: id });
    expect(click).toHaveBeenCalledOnce();
    button.hidden = true;
    expect(JSON.parse(window.eval(expression)).pressed).toBe(false);
    expect(click).toHaveBeenCalledOnce();
  });

  it("does not let a footer inside the block hide the one outside it", () => {
    document.body.innerHTML = `<main><div class="ce-decky-dense"><div data-testid="catalog-footer"><button>Next</button></div></div>
      <div data-testid="modal-actions"><button>Use</button></div></main>`;
    layout(document.querySelector('[data-testid="modal-actions"] button'));
    const use = vi.fn();
    document.querySelector('[data-testid="modal-actions"] button')!.addEventListener("click", use);
    const rows = JSON.parse(window.eval(read)).surfaces[0].rows.map((row: { testid: string }) => row.testid);
    expect(rows.filter((id: string) => id === "catalog-footer")).toHaveLength(1);
    expect(rows).toContain("modal-actions");
    const expression = press.replace("%(label)s", JSON.stringify("Use")).replace("%(scope)s", JSON.stringify("modal-actions"));
    expect(JSON.parse(window.eval(expression))).toMatchObject({ pressed: true, where: "modal-actions" });
    expect(use).toHaveBeenCalledOnce();
  });
});

describe("target panel reader's screens", () => {

  it("reads and presses a modal's own way out that sits outside its block", () => {
    document.body.innerHTML = `<form role="dialog"><div class="ce-decky-dense"><div data-testid="update-state">Up to date</div></div>
      <div><button>Close</button></div></form>`;
    layout(document.querySelector("button"));
    const close = vi.fn();
    document.querySelector("button")!.addEventListener("click", close);
    const rows = JSON.parse(window.eval(read)).surfaces[0].rows;
    expect(rows.find((row: { testid: string }) => row.testid === "untagged-controls").text).toBe("Close");
    expect(JSON.parse(window.eval(pressing("Close")))).toMatchObject({ pressed: true });
    expect(close).toHaveBeenCalledOnce();
  });

  // Steam decides where a `ConfirmModal`'s class lands, on the dialog form or
  // on a box around it, so both are read the same.
  it.each([
    ["on the dialog form", `<form role="dialog" class="ce-decky-dialog"><div>This table did not work</div>
      <div>Keeping it changes nothing.</div><button>Stop using it</button><button>Keep it</button></form>`],
    ["around the dialog form", `<div class="ce-decky-dialog"><form role="dialog"><div>This table did not work</div>
      <div>Keeping it changes nothing.</div><button>Stop using it</button><button>Keep it</button></form></div>`],
  ])("reads and answers a Steam dialog this plugin marked %s", (_where, markup) => {
    document.body.innerHTML = markup;
    const keep = vi.fn();
    const stop = vi.fn();
    const [stopButton, keepButton] = Array.from(document.querySelectorAll("button"));
    layout(keepButton);
    stopButton.addEventListener("click", stop);
    keepButton.addEventListener("click", keep);
    const rows = JSON.parse(window.eval(read)).surfaces[0].rows;
    expect(rows.find((row: { testid: string }) => row.testid === "dialog-text").text)
      .toBe("This table did not work Keeping it changes nothing.");
    expect(rows.find((row: { testid: string }) => row.testid === "untagged-controls").controls
      .map((control: { label: string }) => control.label)).toEqual(["Stop using it", "Keep it"]);
    expect(JSON.parse(window.eval(pressing("Keep it")))).toMatchObject({ pressed: true });
    expect(keep).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
  });

  it("never reads or answers a Steam dialog this plugin did not mark", () => {
    document.body.innerHTML = `<form role="dialog"><div>Exit game?</div><button>Keep it</button></form>`;
    layout(null);
    const keep = vi.fn();
    document.querySelector("button")!.addEventListener("click", keep);
    expect(JSON.parse(window.eval(read)).surfaces).toEqual([]);
    expect(JSON.parse(window.eval(pressing("Keep it"))).pressed).toBe(false);
    expect(keep).not.toHaveBeenCalled();
  });

  it("does not file the footer of the screen under a marked dialog as the dialog's", () => {
    document.body.innerHTML = `<main><div class="ce-decky-dense"><div data-testid="cheat-list">Cheats</div></div>
      <div data-testid="cheat-footer"><button>Apply</button></div>
      <div class="ce-decky-dialog"><form role="dialog"><div>This table did not work</div><button>Keep it</button></form></div></main>`;
    layout(null);
    const surfaces = JSON.parse(window.eval(read)).surfaces;
    const dialog = surfaces.find((surface: { rows: { testid: string }[] }) =>
      surface.rows.some((row) => row.testid === "dialog-text"));
    expect(dialog.rows.map((row: { testid: string }) => row.testid)).toEqual(["dialog-text", "untagged-controls"]);
    expect(dialog.rows[1].controls.map((control: { label: string }) => control.label)).toEqual(["Keep it"]);
  });

  it("presses the control on the screen in front, not the last one in the document", () => {
    document.body.innerHTML = `<form role="dialog" id="front"><div class="ce-decky-dense"><button>Use this game</button></div></form>
      <form role="dialog" id="behind"><div class="ce-decky-dense"><button>Use this game</button></div></form>`;
    const [front, behind] = Array.from(document.querySelectorAll("button"));
    layout(front);
    const pressedFront = vi.fn();
    const pressedBehind = vi.fn();
    front.addEventListener("click", pressedFront);
    behind.addEventListener("click", pressedBehind);
    expect(JSON.parse(window.eval(pressing("Use this game")))).toMatchObject({ pressed: true });
    expect(pressedFront).toHaveBeenCalledOnce();
    expect(pressedBehind).not.toHaveBeenCalled();
  });

  // What `--wait-enabled` is told: ready only for the control a press would land
  // on, enabled and on top, and never by pressing it to find out.
  it("calls a control ready only when it is enabled and on the screen in front", () => {
    document.body.innerHTML = `<form role="dialog" id="stale"><div class="ce-decky-dense">
        <div data-testid="cheat-footer"><button hidden>Apply</button></div></div></form>
      <form role="dialog" id="front"><div class="ce-decky-dense">
        <div data-testid="cheat-footer"><button class="Disabled">Apply</button></div></div></form>`;
    const [stale, front] = Array.from(document.querySelectorAll("button"));
    layout(front);
    const clicked = vi.fn();
    stale.addEventListener("click", clicked);
    front.addEventListener("click", clicked);
    // A closed screen left in the document with an enabled duplicate is not it.
    const greyed = JSON.parse(window.eval(checking("Apply", "cheat-footer")));
    expect(greyed).toMatchObject({ disabled: true });
    expect(greyed.ready).toBeUndefined();
    front.classList.remove("Disabled");
    expect(JSON.parse(window.eval(checking("Apply", "cheat-footer")))).toMatchObject({ ready: true, where: "cheat-footer" });
    expect(clicked).not.toHaveBeenCalled();
  });

  // A press and the wait for one agree: neither reaches a control behind
  // another screen, nor a disabled one, and both reach the one in front.
  it("neither presses nor calls ready a control another screen covers", () => {
    document.body.innerHTML = `<main><div class="ce-decky-dense"><div data-testid="cheat-footer"><button>Apply</button></div></div></main>
      <form role="dialog"><div class="ce-decky-dense"><div data-testid="review-findings">A finding</div></div></form>`;
    layout(document.querySelector('[data-testid="review-findings"]'));
    const applied = vi.fn();
    document.querySelector("button")!.addEventListener("click", applied);
    expect(JSON.parse(window.eval(checking("Apply", "cheat-footer")))).toMatchObject({ covered: true });
    expect(JSON.parse(window.eval(pressing("Apply", "cheat-footer")))).toMatchObject({ pressed: false, covered: true });
    expect(applied).not.toHaveBeenCalled();
  });

  // On the device a disabled Steam button is not what the page names at its
  // middle, so it fails the hit test too, and is still called disabled.
  it("calls a disabled control the page does not name on top disabled, not covered", () => {
    document.body.innerHTML = `<main><div class="ce-decky-dense">
      <div data-testid="panel-actions"><button class="Disabled">Disable all</button></div></div></main>`;
    layout(document.querySelector(".ce-decky-dense"));
    expect(JSON.parse(window.eval(checking("Disable all", "panel-actions")))).toMatchObject({ disabled: true });
    expect(JSON.parse(window.eval(pressing("Disable all", "panel-actions")))).toMatchObject({ pressed: false, disabled: true });
  });

  it("presses a control in front only once it is enabled, as the wait says", () => {
    document.body.innerHTML = `<form role="dialog"><div class="ce-decky-dense">
      <div data-testid="cheat-footer"><button class="Disabled">Apply</button></div></div></form>`;
    const apply = document.querySelector("button")!;
    layout(apply);
    const applied = vi.fn();
    apply.addEventListener("click", applied);
    expect(JSON.parse(window.eval(checking("Apply", "cheat-footer")))).toMatchObject({ disabled: true });
    expect(JSON.parse(window.eval(pressing("Apply", "cheat-footer")))).toMatchObject({ pressed: false, disabled: true });
    expect(applied).not.toHaveBeenCalled();
    apply.classList.remove("Disabled");
    expect(JSON.parse(window.eval(checking("Apply", "cheat-footer")))).toMatchObject({ ready: true });
    expect(applied).not.toHaveBeenCalled();
    expect(JSON.parse(window.eval(pressing("Apply", "cheat-footer")))).toMatchObject({ pressed: true });
    expect(applied).toHaveBeenCalledOnce();
  });

  it("reads and waits on a switch the plugin marked as disabled", () => {
    document.body.innerHTML = `<main><div class="ce-decky-dense"><div data-testid="cheat-row-7">
      <div data-switch="active" data-checked="false" data-disabled="true"><div role="checkbox"></div></div></div></div></main>`;
    const toggle = document.querySelector<HTMLElement>('[role="checkbox"]')!;
    layout(toggle);
    const row = JSON.parse(window.eval(read)).surfaces[0].rows.find((item: { testid: string }) => item.testid === "cheat-row-7");
    expect(row.controls[0]).toMatchObject({ kind: "switch", label: "active", disabled: true });
    expect(JSON.parse(window.eval(checking("active", "cheat-row-7")))).toMatchObject({ disabled: true });
    const flipped = vi.fn();
    toggle.addEventListener("click", flipped);
    expect(JSON.parse(window.eval(pressing("active", "cheat-row-7"))).pressed).toBe(false);
    expect(flipped).not.toHaveBeenCalled();
    toggle.parentElement!.removeAttribute("data-disabled");
    expect(JSON.parse(window.eval(checking("active", "cheat-row-7")))).toMatchObject({ ready: true });
  });

  const dropdowns = () => {
    document.body.innerHTML = `<div class="contextmenu"><div class="item">Half-Life 2</div></div>
      <form role="dialog" id="front"><div class="ce-decky-dense"><div class="dropdown">Borderlands 2</div></div></form>
      <form role="dialog" id="behind"><div class="ce-decky-dense"><div class="dropdown">GE-Proton10-30</div></div></form>`;
    const [front, behind] = Array.from(document.querySelectorAll<HTMLElement>(".dropdown"));
    const stale = vi.fn();
    document.querySelector(".contextmenu .item")!.addEventListener("click", stale);
    const openedBehind = vi.fn();
    behind.addEventListener("click", openedBehind);
    const picked: string[] = [];
    front.addEventListener("click", () => {
      const menu = document.createElement("div");
      menu.className = "contextmenu";
      for (const label of ["Borderlands 2", "Half-Life 2"]) {
        const item = document.createElement("div");
        item.className = "item";
        item.textContent = label;
        item.addEventListener("click", () => { picked.push(label); front.textContent = label; menu.remove(); });
        menu.append(item);
      }
      document.body.append(menu);
    });
    layout(front);
    return { front, stale, openedBehind, picked };
  };

  it("chooses in the dropdown in front, from the menu it just opened, and checks what it shows", async () => {
    const { stale, openedBehind, picked } = dropdowns();
    const answer = JSON.parse(await window.eval(choosing("Half-Life 2")));
    expect(answer).toMatchObject({ chosen: true, option: "Half-Life 2", was: "Borderlands 2", verified: true });
    expect(picked).toEqual(["Half-Life 2"]);
    expect(stale).not.toHaveBeenCalled();
    expect(openedBehind).not.toHaveBeenCalled();
  });

  it("closes a menu it refused by picking the value the control already had", async () => {
    const { front, picked } = dropdowns();
    const answer = JSON.parse(await window.eval(choosing("Atomic Heart")));
    expect(answer).toMatchObject({ chosen: false, menu: "closed by picking the value it already had" });
    expect(picked).toEqual(["Borderlands 2"]);
    expect(front.textContent).toBe("Borderlands 2");
    expect(document.querySelectorAll(".contextmenu")).toHaveLength(1);
  });
});
