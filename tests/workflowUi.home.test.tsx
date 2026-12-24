// The home panel and managed setup, as far as the running-game detector. The shared mocks, fixtures and helpers are in `workflowUi.harness.tsx`, imported first, and the doubles they answer with in `workflowUi.doubles.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHA, details, diagnostics, failureShown, game, inspect, launch, liveRuntime, noRuntime, openAdvanced, openPicker, pressLocalFile, renderContent, revealDetails, status, table } from "./workflowUi.harness";
import { api, steam, modalState, decky, quickAccess, runtimeClient } from "./workflowUi.doubles";
import React from "react";
import { readSupportLog, resetSupportLog } from "../src/supportLog";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { onFastClock } from "./setup/fastClock";
import pluginFactory from "../src/index";
import { ActionFailureModal, CheatsNotSwitchedOnModal } from "../src/modals/ActionFailureModal";
import { PriorDurableCommitError } from "../src/durableWrite";
import { AdvancedModal } from "../src/modals/AdvancedModal";
import { UpdateModal } from "../src/modals/UpdateModal";
import { CheatSelectionModal } from "../src/modals/CheatSelectionModal";
import { ConfirmModal as DeckyConfirmModal } from "@decky/ui";
import { GamePickerModal } from "../src/modals/GamePickerModal";
import { TableReviewModal } from "../src/modals/TableReviewModal";
import { TableSearchModal } from "../src/modals/TableSearchModal";
import { CONTROL_PAGE_SIZE, PANEL_CATCH_UP_DELAY_MS } from "../src/uiModel";
import { MAX_LIVE_CONTROLS } from "../src/runtimeClient";

describe("Home panel and managed setup", () => {
  it.each(["new_holder", "stale_first"])("uses explicitly confirmed refreshed Manage holders (%s)", async (caseName) => {
    const initial = status(true);
    const other = { ...initial.profiles[0], app_id: 20, name: "Other game" };
    if (caseName === "stale_first") initial.profiles.push(other);
    api.getStatus.mockResolvedValue(initial);
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Manage", exact: true }));
    const modal = modalState.nodes.find((node: any) => node.props.onRefreshHolders);
    const refreshed = status(true);
    refreshed.profiles[0].table_sha256 = "9".repeat(64);
    refreshed.profiles.push(other);
    api.getStatus.mockResolvedValue(refreshed);
    const holders = await modal.props.onRefreshHolders();
    expect(holders.holderIds[SHA]).toEqual([20]);
    api.revokeTable.mockClear();
    await modal.props.onRevoke(SHA, caseName === "stale_first" ? [10, 20] : holders.holderIds[SHA]);
    expect(api.revokeTable).toHaveBeenCalledWith(20, SHA);
    expect(api.revokeTable).not.toHaveBeenCalledWith(10, SHA);
    expect(api.stopCEForGame).toHaveBeenCalledWith(20, SHA);
  });

  it("never hands a superseded read to Manage as the current holders", async () => {
    // Two reads overlap and the slower one answers last. The panel already
    // refused to be repainted by it; a caller deciding which games to revoke
    // from, or a detached screen repainting itself, must be answered with what
    // was accepted rather than with the read that lost.
    const initial = status(true);
    const other = { ...initial.profiles[0], app_id: 20, name: "Other game" };
    api.getStatus.mockResolvedValue(initial);
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Manage", exact: true }));
    const modal = modalState.nodes.find((node: any) => node.props.onRefreshHolders);

    // The older read is held open while a newer one learns about a second
    // holder and is accepted.
    let releaseStale!: (value: unknown) => void;
    api.getStatus.mockImplementationOnce(() => new Promise((resolve) => { releaseStale = resolve; }));
    const stale = modal.props.onRefreshHolders();
    await waitFor(() => expect(releaseStale).toBeTypeOf("function"));
    const newer = status(true);
    newer.profiles.push(other);
    api.getStatus.mockResolvedValue(newer);
    expect((await modal.props.onRefreshHolders()).holderIds[SHA]).toEqual([10, 20]);
    await act(async () => { releaseStale(initial); });

    expect((await stale).holderIds[SHA]).toEqual([10, 20]);
    // And a confirmation made from the older set is refused rather than
    // quietly revoking half of the holders: the guard compares against what
    // was accepted, so the holder that read never knew about is still counted.
    api.revokeTable.mockClear();
    await expect(modal.props.onRevoke(SHA, [10])).rejects.toThrow(/holder games changed/);
    expect(api.revokeTable).not.toHaveBeenCalled();
  });

  it("makes an overtaken blocked-table read wait for the one that overtook it", async () => {
    // The same for the record a detached Search repaints its marks from.
    api.listBlockedTables.mockResolvedValue({ schema: 1, reason: null, tables: [] });
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Search", exact: true }));
    const search = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.props?.onRefreshBlocked);
      expect(node).toBeTruthy();
      return node;
    });

    let releaseOlder!: (value: unknown) => void;
    let releaseNewer!: (value: unknown) => void;
    api.listBlockedTables
      .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseNewer = resolve; }));
    const older = search.props.onRefreshBlocked();
    const newer = search.props.onRefreshBlocked();
    await waitFor(() => expect(releaseNewer).toBeTypeOf("function"));

    let settled = false;
    void older.then(() => { settled = true; });
    await act(async () => { releaseOlder({ schema: 1, reason: null, tables: [] }); });
    expect(settled).toBe(false);

    await act(async () => {
      releaseNewer({ schema: 1, reason: null, tables: [{ key: SHA, sha256: SHA, reason: "did not switch on", cause: "refused", origins: [] }] });
    });
    expect(Object.keys((await older).byDigest)).toEqual([SHA]);
    expect(Object.keys((await newer).byDigest)).toEqual([SHA]);
  });

  it("makes an overtaken read wait for the one that overtook it", async () => {
    // The other completion order, and the one the accepted snapshot could not
    // answer: the newer read is still in flight when the older one lands, so
    // there is nothing accepted yet that is newer than the caller's question.
    // Answering from before the newer read is answering with a state already
    // known to be out of date.
    const initial = status(true);
    const other = { ...initial.profiles[0], app_id: 20, name: "Other game" };
    api.getStatus.mockResolvedValue(initial);
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Manage", exact: true }));
    const modal = modalState.nodes.find((node: any) => node.props.onRefreshHolders);

    let releaseOlder!: (value: unknown) => void;
    let releaseNewer!: (value: unknown) => void;
    api.getStatus
      .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseNewer = resolve; }));
    const older = modal.props.onRefreshHolders();
    const newer = modal.props.onRefreshHolders();
    await waitFor(() => expect(releaseNewer).toBeTypeOf("function"));

    let settled = false;
    void older.then(() => { settled = true; });
    const updated = status(true);
    updated.profiles.push(other);
    await act(async () => { releaseOlder(initial); });
    // Still nothing true to say: the read that won has not answered yet.
    expect(settled).toBe(false);

    await act(async () => { releaseNewer(updated); });
    expect((await older).holderIds[SHA]).toEqual([10, 20]);
    expect((await newer).holderIds[SHA]).toEqual([10, 20]);
  });

  it.each(["winner pending", "winner already answered"])(
      "answers an overtaken read that failed with the read that overtook it (%s)", async (order) => {
    // A read that was overtaken and then failed used to report its own failure,
    // so a press could be refused over an error about a question the winning
    // read had already answered.
    const initial = status(true);
    const other = { ...initial.profiles[0], app_id: 20, name: "Other game" };
    api.getStatus.mockResolvedValue(initial);
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Manage", exact: true }));
    const modal = modalState.nodes.find((node: any) => node.props.onRefreshHolders);

    let failOlder!: (cause: unknown) => void;
    let releaseNewer!: (value: unknown) => void;
    api.getStatus
      .mockImplementationOnce(() => new Promise((_, reject) => { failOlder = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseNewer = resolve; }));
    const older = modal.props.onRefreshHolders().catch((cause: Error) => cause);
    const newer = modal.props.onRefreshHolders();
    await waitFor(() => expect(releaseNewer).toBeTypeOf("function"));
    const updated = status(true);
    updated.profiles.push(other);

    if (order === "winner already answered") {
      await act(async () => { releaseNewer(updated); });
      await act(async () => { failOlder(new Error("status unavailable")); });
    } else {
      let settled = false;
      void older.then(() => { settled = true; });
      await act(async () => { failOlder(new Error("status unavailable")); });
      // Nothing true to say yet, and its own failure is not an answer.
      expect(settled).toBe(false);
      await act(async () => { releaseNewer(updated); });
    }

    expect((await older as any).holderIds[SHA]).toEqual([10, 20]);
    expect((await newer).holderIds[SHA]).toEqual([10, 20]);
    // And the press that follows is decided from what is current: a
    // confirmation of the set the failed read never saw is refused.
    api.getStatus.mockResolvedValue(updated);
    api.revokeTable.mockClear();
    await expect(modal.props.onRevoke(SHA, [10])).rejects.toThrow(/holder games changed/);
    expect(api.revokeTable).not.toHaveBeenCalled();
  });

  it("fails an overtaken read with the read that overtook it", async () => {
    // Substituting an older snapshot for a newer read that failed would answer
    // a question nobody could answer, and the caller is deciding with it.
    const initial = status(true);
    api.getStatus.mockResolvedValue(initial);
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Manage", exact: true }));
    const modal = modalState.nodes.find((node: any) => node.props.onRefreshHolders);

    let releaseOlder!: (value: unknown) => void;
    let failNewer!: (cause: unknown) => void;
    api.getStatus
      .mockImplementationOnce(() => new Promise((resolve) => { releaseOlder = resolve; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { failNewer = reject; }));
    // Both failures are observed from the moment they can happen: an unhandled
    // rejection here would be this test's own doing rather than the panel's.
    const older = modal.props.onRefreshHolders().catch((cause: Error) => cause);
    const newer = modal.props.onRefreshHolders().catch(() => "failed");
    await waitFor(() => expect(failNewer).toBeTypeOf("function"));
    await act(async () => { releaseOlder(initial); });
    await act(async () => { failNewer(new Error("status unavailable")); });

    expect(await older).toBeInstanceOf(Error);
    expect((await older as Error).message).toContain("status unavailable");
    expect(await newer).toBe("failed");
  });

  it("never hands a superseded blocked-table read to a detached screen", async () => {
    api.listBlockedTables.mockResolvedValue({ schema: 1, reason: null, tables: [] });
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Search", exact: true }));
    const search = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.props?.onRefreshBlocked);
      expect(node).toBeTruthy();
      return node;
    });

    let releaseStale!: (value: unknown) => void;
    api.listBlockedTables.mockImplementationOnce(() => new Promise((resolve) => { releaseStale = resolve; }));
    const stale = search.props.onRefreshBlocked();
    await waitFor(() => expect(releaseStale).toBeTypeOf("function"));
    const marked = { schema: 1, reason: null, tables: [{ key: SHA, sha256: SHA, reason: "did not switch on", cause: "refused", origins: [] }] };
    api.listBlockedTables.mockResolvedValue(marked);
    expect(Object.keys((await search.props.onRefreshBlocked()).byDigest)).toEqual([SHA]);
    await act(async () => { releaseStale({ schema: 1, reason: null, tables: [] }); });

    // The detached screen cannot see this panel's generations, so what it is
    // handed has to be the accepted record rather than the read that lost.
    expect(Object.keys((await stale).byDigest)).toEqual([SHA]);
  });

  it.each(["single", "all"])("reconciles an uncertain committed clear without retrying (%s)", async (mode) => {
    api.listBlockedTables.mockResolvedValue({ schema: 1, reason: null, tables: [{ key: SHA, sha256: SHA, reason: "failed", origins: [] }] });
    const write = mode === "single" ? api.unblockTable : api.clearBlockedTables;
    write.mockImplementation(async () => {
      api.listBlockedTables.mockResolvedValue({ schema: 1, reason: null, tables: [] });
      throw Object.assign(new Error("directory sync failed"), { pythonTraceback: "Traceback (most recent call last):\nDurabilityUnknownError: replaced" });
    });
    renderContent();
    await screen.findByText("Game.CT");
    fireEvent.click(screen.getByRole("button", { name: "Advanced…", exact: true }));
    const advanced = modalState.nodes.find((node: any) => node.type === AdvancedModal);
    if (mode === "single") await expect(advanced.props.onUnblockTable(SHA)).resolves.toBeUndefined();
    else await expect(advanced.props.onClearBlockedTables()).resolves.toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("requests the selected stopped game's build when history exists", async () => {
    const snapshot = status(true);
    snapshot.table_compatibility = { schema: 2, reason: null, entries: [{ app_id: 10, table_sha256: SHA, target_process: "game.exe", pe_version: null, steam_build_id: "1", last_working_at: 1, invalidated: false, state: "unknown" }] };
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();
    await waitFor(() => expect(api.getStatus).toHaveBeenCalledWith(10));
  });

  it("opens device-wide Manage with no selected game", async () => {
    const snapshot = status(true);
    snapshot.table_compatibility = { schema: 2, reason: null, entries: [{ app_id: 99, table_sha256: SHA, target_process: "game.exe", pe_version: "1", steam_build_id: null, last_working_at: 1, invalidated: false, state: "matching" }] };
    api.getStatus.mockResolvedValue(snapshot);
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    steam.listInstalledGames.mockResolvedValue([]);
    renderContent();
    const manage = await screen.findByRole("button", { name: "Manage", exact: true });
    await waitFor(() => expect((screen.getByRole("button", { name: "Manage", exact: true }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Manage", exact: true }));
    const modal = modalState.nodes.find((node: any) => node.props.canSelect === false);
    expect(modal).toBeTruthy();
    expect(modal.props.otherTables).toEqual([table]);
    // The route to a local file is offered here too: the file joins this
    // device's library with no game at all, and what waits for a game is the
    // association and the authorization that Use performs on the row it
    // produces. Withholding the press left this screen with no sign the route
    // existed, on the one screen that carries it.
    expect(modal.props.onOpenLocalFile).toBeTypeOf("function");
    expect(modal.props.compatibility).toEqual([expect.objectContaining({ app_id: 99, table_sha256: SHA, state: "unknown" })]);
  });

  it.each(["success", "refresh_failed", "reply_lost"])("clears Home after bulk deletion including uncertain outcomes (%s)", async (outcome) => {
    api.deleteManagedData.mockImplementation(async () => {
      if (outcome === "refresh_failed") api.getStatus.mockRejectedValue(new Error("status temporarily unavailable"));
      else api.getStatus.mockResolvedValue(status(false));
      if (outcome === "reply_lost") throw new Error("deletion reply lost");
      return { scope: "all", deleted: [], failed: [], readiness: null };
    });
    renderContent();
    await screen.findByText("Game.CT");
    const advanced = await openAdvanced();
    await act(async () => {
      if (outcome === "reply_lost") await expect(advanced.props.onDeleteManagedData("all")).rejects.toThrow("deletion reply lost");
      else await expect(advanced.props.onDeleteManagedData("all")).resolves.toMatchObject({ scope: "all", failed: [] });
    });
    expect(screen.queryByText("Game.CT")).toBeNull();
  });

  it("keeps this side exactly as it was when the deletion was refused", async () => {
    // The panel reconciles after a deletion whose reply it never got, because a
    // deletion commits before the call returns. A refusal is the opposite case:
    // the backend checked before touching anything and said so, and forgetting
    // the game the user chose for a deletion that did not happen is a
    // disagreement this side invents by itself.
    // As Decky Loader 3.2.6 delivers it: an empty message, with the Python text
    // only in the traceback. That loader is why `src/errors.ts` exists.
    api.deleteManagedData.mockRejectedValue(Object.assign(new Error(""), {
      name: "Python ValueError",
      pythonTraceback: "Traceback (most recent call last):\nValueError: nothing was deleted; a Cheat Engine process CE Decky owns is still running; stop it first",
    }));
    renderContent();
    await screen.findByText("Game.CT");
    const advanced = await openAdvanced();
    // Set after the panel has settled, because mounting with a live game list
    // is itself allowed to forget a remembered choice.
    window.localStorage.setItem("ce-decky.selected-game.v1", JSON.stringify({ appId: 99, isShortcut: false, at: Date.now() }));

    await act(async () => {
      await expect(advanced.props.onDeleteManagedData("all")).rejects.toThrow();
    });
    expect(window.localStorage.getItem("ce-decky.selected-game.v1")).not.toBeNull();
    // And the panel still describes what is still there.
    expect(screen.getByText("Game.CT")).toBeTruthy();
  });

  it("returns this side to first run when everything is deleted", async () => {
    // "Everything" promises a first-run CE Decky, and this side keeps durable
    // choices the file sweep cannot reach: the game the user picked by hand,
    // which a panel mounting with no game running restores by itself. A
    // deletion that leaves it is a first run that opens on the state it was
    // supposed to have forgotten.
    api.deleteManagedData.mockResolvedValue({ scope: "all", deleted: [], failed: [], readiness: null });
    renderContent();
    await screen.findByText("Game.CT");
    const advanced = await openAdvanced();
    window.localStorage.setItem("ce-decky.selected-game.v1", JSON.stringify({ appId: 99, isShortcut: false, at: Date.now() }));

    await act(async () => { await advanced.props.onDeleteManagedData("all"); });
    expect(window.localStorage.getItem("ce-decky.selected-game.v1")).toBeNull();

    // A narrower scope is not a first run and leaves the choice alone.
    window.localStorage.setItem("ce-decky.selected-game.v1", JSON.stringify({ appId: 99, isShortcut: false, at: Date.now() }));
    api.deleteManagedData.mockResolvedValue({ scope: "cache", deleted: [], failed: [], readiness: null });
    await act(async () => { await advanced.props.onDeleteManagedData("cache"); });
    expect(window.localStorage.getItem("ce-decky.selected-game.v1")).not.toBeNull();
  });

  it.each([false, true])("gives user-started setup one failure owner (reinstall=%s)", async (force) => {
    api.getStatus.mockResolvedValue(status(false, force));
    api.getManagedCECapability.mockResolvedValue({
      schema: 3, mode: "managed_install", managed_install_available: true, release_manifest_loaded: true,
      network_download_enabled: true, native_extraction_enabled: true, reason: "ready",
      release: { visible_version: "7.7", artifact_filename: "CE.exe", sha256: "b".repeat(64), size: 1, reviewed_at: "2026-08-23" },
      operation: null,
    });
    api.startManagedCEInstall.mockRejectedValue(new Error("native CE extraction failed"));
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    renderContent();

    const button = await screen.findByRole("button", { name: force ? /^(Reinstall|Install)$/ : "Download and install CE" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    if (force) {
      await waitFor(() => expect(modalState.nodes).toHaveLength(1));
      act(() => modalState.nodes[0].props.onOK());
    }
    await waitFor(() => expect(api.startManagedCEInstall).toHaveBeenCalledWith(force));
    expect(await screen.findByText("native CE extraction failed")).toBeTruthy();
    await waitFor(() => expect(modalState.nodes.some((node) => node.props.strTitle === "Cheat Engine could not be downloaded")).toBe(true));
    expect(modalState.nodes.some((node) => node.type === ActionFailureModal)).toBe(false);
    const visible = modalState.nodes.filter((_node, index) => modalState.closes[index].mock.calls.length === 0);
    expect(visible).toHaveLength(1);
    expect(visible[0].props.strTitle).toBe("Cheat Engine could not be downloaded");
  });

  it("recovers from a lost first status read without remounting the panel", async () => {
    // A single transient RPC failure at mount used to leave Home an
    // indefinitely disabled loading screen: nothing retried it, and every
    // action rendered in that state is a no-op.
    api.getStatus.mockRejectedValueOnce(new Error("router closed")).mockResolvedValue(status(true));
    renderContent();

    const failure = await screen.findByTestId("setup-status-error");
    expect(failure.textContent).toContain("router closed");
    expect(screen.getByText("Loading plugin status…")).toBeTruthy();
    fireEvent.click(within(failure).getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(screen.queryByText("Loading plugin status…")).toBeNull());
    expect(await screen.findByText("Game.CT", undefined, { timeout: 4000 })).toBeTruthy();
  }, 8000);

  it.each(["User canceled", new Error("User canceled")])(
    "treats local-table picker cancellation as benign (%#)",
    async (reason) => {
      decky.openFilePicker.mockRejectedValueOnce(reason);
      renderContent();
      expect(await screen.findByText("Game.CT")).toBeTruthy();

      await pressLocalFile();
      await waitFor(() => expect(decky.openFilePicker).toHaveBeenCalledTimes(1));

      expect(api.inspectTableSource).not.toHaveBeenCalled();
      expect(api.importTable).not.toHaveBeenCalled();
      expect(screen.queryByTestId("panel-error")).toBeNull();
      expect(decky.toast).not.toHaveBeenCalled();
    },
  );

  it("surfaces a real local-table picker failure without importing", async () => {
    decky.openFilePicker.mockRejectedValueOnce(new Error("permission denied"));
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();

    await pressLocalFile();

    expect((await screen.findByTestId("panel-error")).textContent).toContain("permission denied");
    expect(api.inspectTableSource).not.toHaveBeenCalled();
    expect(api.importTable).not.toHaveBeenCalled();
    expect(failureShown()).toBe("permission denied");
  });

  it("imports a direct CT before trying to inspect it as an archive", async () => {
    // Import is the route that hashes unusable exact bytes and records them for
    // the selected game. Preflighting a direct CT through archive inspection
    // rejected a malformed table first, so the actual controller workflow
    // bypassed the durable not-working record the backend already implements.
    decky.openFilePicker.mockResolvedValueOnce({
      path: "/home/deck/Damaged.CT",
      realpath: "/home/deck/Damaged.CT",
    });
    api.importTable.mockRejectedValueOnce(new Error("table XML is not well-formed"));
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();

    await pressLocalFile();

    await waitFor(() => expect(api.importTable).toHaveBeenCalledWith(
      "/home/deck/Damaged.CT", null, null, 10,
    ));
    expect(api.inspectTableSource).not.toHaveBeenCalled();
    expect(failureShown()).toBe("table XML is not well-formed");
  });

  it("reports a local import that committed, whatever the read after it does", async () => {
    // With no game chosen the file joins this device's library and that is the
    // whole of what the press promised. The status read after it is
    // reconciliation: awaited, one that failed for a moment reported the import
    // as failed for a table that is on the device, and the reader's next move
    // is to import it again.
    const blank = status(true);
    blank.profiles = [];
    api.getStatus.mockResolvedValue(blank);
    steam.listRunningGames.mockResolvedValue({ available: true, games: [] });
    decky.openFilePicker.mockResolvedValueOnce({
      path: "/home/deck/Table.CT", realpath: "/home/deck/Table.CT",
    });
    api.importTable.mockResolvedValueOnce({ sha256: "f".repeat(64), filename: "Table.CT" });
    renderContent();
    await waitFor(() => expect(api.getStatus).toHaveBeenCalled());
    api.getStatus.mockRejectedValue(new Error("the backend did not answer"));

    await pressLocalFile();

    await waitFor(() => expect(api.importTable).toHaveBeenCalledWith(
      "/home/deck/Table.CT", null, null, null,
    ));
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: "Table.CT is on this device. Choose a game to use it.",
    })));
    expect(failureShown()).toBeNull();
  });

  it.each(["User canceled", new Error("User canceled")])(
    "treats Cheat Engine picker cancellation as benign (%#)",
    async (reason) => {
      decky.openFilePicker.mockRejectedValueOnce(reason);
      renderContent();
      expect(await screen.findByText("Game.CT")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Advanced…" }));
      const advanced = await waitFor(() => {
        const node = modalState.nodes.find((item: any) => item.type === AdvancedModal);
        expect(node).toBeTruthy();
        return node;
      });

      await advanced.props.onPickCE();

      expect(api.importCE).not.toHaveBeenCalled();
      expect(screen.queryByTestId("panel-error")).toBeNull();
      expect(decky.toast).not.toHaveBeenCalled();
    },
  );

  it("surfaces a real Cheat Engine picker failure without importing", async () => {
    decky.openFilePicker.mockRejectedValueOnce(new Error("permission denied"));
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Advanced…" }));
    const advanced = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.type === AdvancedModal);
      expect(node).toBeTruthy();
      return node;
    });

    await expect(advanced.props.onPickCE()).rejects.toThrow("permission denied");

    expect((await screen.findByTestId("panel-error")).textContent).toContain("permission denied");
    expect(api.importCE).not.toHaveBeenCalled();
    expect(failureShown()).toBe("permission denied");
  });

  it("does not report a successful repair as failed when the optional setup capability is unreadable", async () => {
    // Managed install is optional and its failure is surfaced on its own, but it
    // was a hard member of the refresh chain that runs after a durable action.
    api.repairSessionState.mockResolvedValue({ discarded: true, was_symlink: false, app_id: 10 });
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();

    api.getManagedCECapability.mockRejectedValue(new Error("managed manifest unreadable"));
    fireEvent.click(await screen.findByRole("button", { name: "Advanced…" }));
    const advanced = await waitFor(() => {
      const node = modalState.nodes.find((item: any) => item.type === AdvancedModal);
      expect(node).toBeTruthy();
      return node;
    });
    await advanced.props.onRepairSessionState();
    expect(api.repairSessionState).toHaveBeenCalledWith(10);
    expect(decky.toast).not.toHaveBeenCalledWith(expect.objectContaining({ body: "managed manifest unreadable" }));
  });

  it("auto-detects the one running library game and shows exact active table/live cheats", async () => {
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    expect(screen.getByText(/Steam · game\.exe/)).toBeTruthy();
    expect(screen.getByText("1 active")).toBeTruthy();
    expect(screen.getByText("Health")).toBeTruthy();
  });

  it("reads the live state again each time the panel comes back into view", async () => {
    // The panel stays mounted while the menu is closed, so a pinned value
    // showed what the game held when it was last read.
    renderContent();
    expect(await screen.findByText("1 active")).toBeTruthy();
    const before = runtimeClient.queryRuntimeControlsPartial.mock.calls.length;
    await act(async () => { quickAccess.visible = false; quickAccess.listeners.forEach((notify) => notify()); });
    expect(runtimeClient.queryRuntimeControlsPartial.mock.calls.length).toBe(before);
    await act(async () => { quickAccess.visible = true; quickAccess.listeners.forEach((notify) => notify()); });
    await waitFor(() => expect(runtimeClient.queryRuntimeControlsPartial.mock.calls.length).toBe(before + 1));
  });

  it("reads again after a read that was still out when the panel came back, and not when it only closed", async () => {
    // The read still out began before the panel came back. Its request used
    // to be spent on it, so nothing newer was read once it ended.
    renderContent();
    expect(await screen.findByText("1 active")).toBeTruthy();
    const answer = { envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] };
    const releases: Array<() => void> = [];
    runtimeClient.queryRuntimeControlsPartial
      .mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve(answer)); }));
    const toggle = async (visible: boolean) => act(async () => {
      quickAccess.visible = visible;
      quickAccess.listeners.forEach((notify) => notify());
    });
    const before = runtimeClient.queryRuntimeControlsPartial.mock.calls.length;
    await toggle(false);
    await toggle(true);
    await waitFor(() => expect(releases.length).toBe(1));
    // Closed and reopened while that read is out: still one read at a time.
    await toggle(false);
    await toggle(true);
    expect(runtimeClient.queryRuntimeControlsPartial.mock.calls.length).toBe(before + 1);
    await act(async () => { releases[0](); });
    await waitFor(() => expect(runtimeClient.queryRuntimeControlsPartial.mock.calls.length).toBe(before + 2));
    // Closed while the second is out and left closed: nothing is owed after it.
    await toggle(false);
    await act(async () => { releases[1](); });
    await act(async () => { await Promise.resolve(); });
    expect(runtimeClient.queryRuntimeControlsPartial.mock.calls.length).toBe(before + 2);
    runtimeClient.queryRuntimeControlsPartial.mockReset();
  });

  it("drops a background read a press overtook instead of drawing it over the press's own result", async () => {
    // The read on show runs outside any press, so a press can start while it
    // is still out; what it then brings back is older than the press's readback.
    renderContent();
    expect(await screen.findByText("1 active")).toBeTruthy();
    const stale = { envelope: liveRuntime(), results: liveRuntime().status.results, unavailable: [] };
    const off = { envelope: liveRuntime(), results: [{ ...liveRuntime().status.results[0], active: false, generation: 3 }], unavailable: [] };
    let release!: () => void;
    runtimeClient.queryRuntimeControlsPartial
      .mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(stale); }))
      .mockResolvedValue(off);
    runtimeClient.deactivateAllActiveControls.mockResolvedValue({
      queried: 1, active: 1, deactivated: 1, deactivatedIds: [7], corrected: 0, correctedIds: [], writtenOffIds: [], envelope: liveRuntime(),
    });
    await act(async () => { quickAccess.visible = false; quickAccess.listeners.forEach((notify) => notify()); });
    await act(async () => { quickAccess.visible = true; quickAccess.listeners.forEach((notify) => notify()); });
    await waitFor(() => expect(release).toBeTypeOf("function"));
    fireEvent.click(await screen.findByRole("button", { name: "Disable all" }));
    await waitFor(() => expect(screen.queryByText("1 active")).toBeNull());
    await act(async () => { release(); });
    expect(screen.queryByText("1 active")).toBeNull();
  });

  it("reads its own runtime lines in place and keeps a stop for the ones the backend wrote", async () => {
    // Home spends almost all of its time on an attached session, so a stop on
    // that line is one the ring rests on with nothing to press on every pass
    // down a panel of controls. It had one because the line was cut to the row
    // and a cut line has to be openable - "Cheat Engine is not running for this
    // table. Details …" in a 300 pixel panel, on the television as well as on
    // the handheld. A line read in place wraps instead, so there is nothing left
    // on it to open. A message the backend wrote has no bounded length and
    // wrapping the whole of it would push the panel's own controls down the
    // screen, so that one keeps its stop and stays cut to the line.
    renderContent();
    expect(await screen.findByText("1 active")).toBeTruthy();
    const connected = screen.getByTestId("runtime-row");
    expect(connected.querySelector('[data-testid="focusable"]')).toBeNull();
    expect(connected.querySelector(".ce-decky-ellipsis")).toBeNull();

    cleanup();
    const refused = () => {
      const runtime = liveRuntime();
      runtime.status.table_load_state = "failed";
      runtime.status.table_load_error = "Cheat Engine refused to open the table";
      return runtime;
    };
    api.getRuntimeStatus.mockResolvedValue(refused());
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: refused(), results: refused().status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: refused(), results: refused().status.results, unavailable: [] });
    renderContent();
    const failed = await screen.findByTestId("runtime-row");
    await waitFor(() => expect(failed.textContent).toContain("Cheat Engine refused to open the table"));
    expect(failed.querySelector('[data-testid="focusable"]')).toBeTruthy();
    expect(failed.querySelector(".ce-decky-ellipsis")).toBeTruthy();
  });

  it("says the table was not opened instead of presenting an empty session as connected", async () => {
    // Cheat Engine attached with an empty address list answers "missing" for
    // every record, so no cheat has a switch and none of them can be pinned -
    // which used to be indistinguishable from a table CE Decky cannot support.
    const failed = () => {
      const runtime = liveRuntime();
      runtime.status.table_load_state = "failed";
      runtime.status.table_load_error = "Cheat Engine refused to open the table";
      return runtime;
    };
    api.getRuntimeStatus.mockResolvedValue(failed());
    // The live snapshot republishes the envelope it read, so the failure has to
    // survive that too or the row goes back to reporting a healthy session.
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: failed(), results: failed().status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: failed(), results: failed().status.results, unavailable: [] });
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    // The finding leads: a short cause the backend named becomes the label,
    // which is the first thing on the row, and the generic wording it replaced
    // said only what the row already means.
    const row = screen.getByTestId("runtime-row");
    await waitFor(() => expect(row.textContent).toContain("Cheat Engine refused to open the table"));
    expect(row.textContent).not.toContain("Table not loaded");
    expect(row.textContent?.slice(0, 40)).toContain("Cheat Engine refused");
    expect(row.textContent).toContain("Stop Cheat Engine and start it again");
  });

  it("leads the line with a cause too long to be a label", async () => {
    // Longer than a label can carry, so it stays in the description - but at
    // the front of it, because the row is cut to one line and the front is
    // what the reader gets. Our own framing follows it.
    const long = "the table's script refused to run and Cheat Engine reported that its address list stayed empty";
    const failed = () => {
      const runtime = liveRuntime();
      runtime.status.table_load_state = "failed";
      runtime.status.table_load_error = long;
      return runtime;
    };
    api.getRuntimeStatus.mockResolvedValue(failed());
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: failed(), results: failed().status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: failed(), results: failed().status.results, unavailable: [] });
    renderContent();

    const row = await screen.findByTestId("runtime-row");
    await waitFor(() => expect(row.textContent).toContain(long));
    expect(row.textContent).toContain("Table not loaded");
    expect(row.textContent?.indexOf(long)).toBeLessThan(row.textContent!.indexOf("Stop Cheat Engine"));
  });

  it("does not offer live cheats for a session whose table was never opened", async () => {
    // The row above says what happened; this is the other half of it. Attached
    // is not loaded, and every record in that session answers "missing", so
    // nothing here may treat it as a session live control can run from.
    const failed = () => {
      const runtime = liveRuntime();
      runtime.status.table_load_state = "failed";
      runtime.status.table_load_error = "Cheat Engine refused to open the table";
      return runtime;
    };
    api.getRuntimeStatus.mockResolvedValue(failed());
    runtimeClient.queryRuntimeControls.mockResolvedValue({ envelope: failed(), results: failed().status.results });
    runtimeClient.queryRuntimeControlsPartial.mockResolvedValue({ envelope: failed(), results: failed().status.results, unavailable: [] });
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    // The pinned cheat of a healthy session is on this panel; this one has none
    // to offer, because the table it would come from is not in Cheat Engine.
    expect(screen.queryByText("1 active")).toBeNull();
  });

  it("asks before recording anything when Cheat Engine refuses one of its cheats", async () => {
    // Enabling cheats happens inside the configurator, so a message on the Home
    // panel is one a user never sees: the user is asked once, in front of
    // everything else. Nothing durable is written until that is answered -
    // marking first meant the answer could not undo it without a second write,
    // and every way of dismissing the dialog had to count as one of the two
    // answers, the controller's own Back button included.
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const pickerIndex = modalState.nodes.findIndex((node: any) => node.type === CheatSelectionModal);
    const picker = modalState.nodes[pickerIndex];

    await picker.props.onTableRefused("“Init” did not switch on: Cheat Engine ran it and it went straight back off.");

    // This screen goes first. The question opens as a window of its own, and
    // raised while the picker is still up it is a window behind a window: on
    // the device that is a toast saying the table did not work and nothing
    // else, with Apply available again and no way to reach the one answer that
    // helps. A table that ran a cheat and had it come straight back off is not
    // a thing to go on configuring either.
    expect(modalState.closes[pickerIndex]).toHaveBeenCalled();

    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });
    expect(confirm.props.strTitle).toBe("This table did not work");
    // Asked, never done silently: nothing is recorded and nothing is withdrawn.
    expect(api.blockTable).not.toHaveBeenCalled();
    expect(api.setExecutionConsent).not.toHaveBeenCalled();
  });

  it("writes nothing at all when the table is kept, however the dialog is dismissed", async () => {
    // Steam routes the controller's Back button to `onCancel`, the same handler
    // the "Keep it" button uses, so this one press has to be safe: a reflex
    // dismissal must not leave durable state behind, and keeping a table has to
    // keep it usable rather than leaving it marked as not working.
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);
    await picker.props.onTableRefused("“Init” did not switch on.");
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });
    // What the press actually does: the bytes stay, search goes on showing the
    // copy, and what the mark costs is using it again until it is cleared.
    expect(confirm.props.strDescription).not.toMatch(/search stops offering/);
    expect(confirm.props.strDescription).toMatch(/stays on this device/);
    expect(confirm.props.strDescription).toMatch(/until you clear the mark/);

    await act(async () => { confirm.props.onCancel(); });

    // Nothing was recorded, so nothing has to be undone: no mark to clear, no
    // authorization touched, no automatic loading changed.
    expect(api.blockTable).not.toHaveBeenCalled();
    expect(api.unblockTable).not.toHaveBeenCalled();
    expect(api.setExecutionConsent).not.toHaveBeenCalled();
    expect(api.setAutoload).not.toHaveBeenCalled();
  });

  it("reports an uncertain Failed write from exact readback without repeating it", async () => {
    api.blockTable.mockImplementation(async () => {
      api.listBlockedTables.mockResolvedValue({ schema: 1, reason: null, tables: [{ key: SHA, sha256: SHA, reason: "failed", cause: "refused", origins: [] }] });
      throw Object.assign(new Error("directory sync failed"), { pythonTraceback: "Traceback (most recent call last):\nDurabilityUnknownError: replaced" });
    });
    renderContent();
    const picker = await openPicker();
    await picker.props.onTableRefused("Init did not switch on.");
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });
    await act(async () => { confirm.props.onOK(); });
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining("It is marked as not working") })));
    expect(api.blockTable).toHaveBeenCalledTimes(1);
  });

  it("still stops using the table when the mark cannot be recorded", async () => {
    // The user asked to stop using this table, and that has to happen whatever
    // the bookkeeping does. Best effort on top of a failure they have already
    // been told about: nothing here may replace it with one about a record.
    api.blockTable.mockRejectedValue(new Error("state is read-only"));
    api.setExecutionConsent.mockResolvedValue({});
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);
    await picker.props.onTableRefused("“Init” did not switch on.");
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });

    await act(async () => { confirm.props.onOK(); });

    await waitFor(() => expect(api.blockTable).toHaveBeenCalledWith(SHA, "“Init” did not switch on.", 10));
    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("could not record"),
    })));
  });

  it("offers the repaired copy where a pattern is missing and the repair is proven", async () => {
    // The other door to the same press. Review can only ask the scan question
    // where this device knows which program the game runs, so a table that got
    // past Review unchecked meets the offer here - the first time a cheat from
    // it is switched on and comes straight back off.
    api.checkTableScans.mockResolvedValueOnce({
      source: "file", present: ["aobHealth"], missing: ["aobSpeed"], not_checked: [],
      elapsed_ms: 690, reason: null, repairable: true, ambiguous: [],
    });
    api.prepareTableCopy.mockResolvedValue({ ...table, sha256: "f".repeat(64) });
    renderContent();
    const picker = await openPicker();
    await picker.props.onTableRefused("“Init” did not switch on.");
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });

    // The answer that might leave them with a working table comes before the
    // one that retires it, and the pattern is named rather than implied.
    expect(confirm.props.strOKButtonText).toBe("Try a repaired copy");
    expect(confirm.props.strMiddleButtonText).toBe("Stop using it");
    expect(confirm.props.strCancelButtonText).toBe("Keep it");
    expect(confirm.props.strDescription).toContain("aobSpeed");

    await act(async () => { confirm.props.onOK(); });

    // Nothing durable: the copy is new bytes, and the consent for them is given
    // on the Review this opens rather than here.
    await waitFor(() => expect(api.prepareTableCopy).toHaveBeenCalledWith(SHA, 10, null));
    expect(api.blockTable).not.toHaveBeenCalled();
    expect(api.revokeTable).not.toHaveBeenCalled();
  });

  it("falls back to the two answers it has always had when no repair can be proved", async () => {
    // A pattern is missing and the rest of that script still needs the code
    // that would have to go. The dialog says so rather than offering a press
    // that refuses itself.
    api.checkTableScans.mockResolvedValueOnce({
      source: "file", present: [], missing: ["aobSpeed"], not_checked: [],
      elapsed_ms: 12, reason: null, repairable: false, ambiguous: [],
    });
    renderContent();
    const picker = await openPicker();
    await picker.props.onTableRefused("“Init” did not switch on.");
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });

    expect(confirm.props.strOKButtonText).toBe("Stop using it");
    expect(confirm.props.strMiddleButtonText).toBeUndefined();
    expect(confirm.props.strDescription).toContain("cannot make a copy without that pattern");
  });

  it("replaces the different-build guess when every pattern was found, in the dialog and the mark", async () => {
    // On the device the check found all 34 of the table's patterns in the
    // game's program, and the dialog still said the table was written for a
    // different build, beside that finding - and kept it in the mark.
    const { DIFFERENT_BUILD_EXPLANATION, EVERY_PATTERN_FOUND } = await import("../src/runtimeClient");
    api.checkTableScans.mockResolvedValueOnce({
      source: "file", present: ["aobHealth", "aobJump"], missing: [], not_checked: [],
      elapsed_ms: 716, reason: null, repairable: false, ambiguous: [],
    });
    api.blockTable.mockResolvedValue({});
    renderContent();
    const picker = await openPicker();
    await picker.props.onTableRefused(`“Activate” did not switch on: Cheat Engine ran it and it went straight back off. ${DIFFERENT_BUILD_EXPLANATION}`);
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });

    const stated = `“Activate” did not switch on: Cheat Engine ran it and it went straight back off. ${EVERY_PATTERN_FOUND}`;
    expect(confirm.props.strDescription).toContain(stated);
    expect(confirm.props.strDescription).not.toContain("different build");
    // The check reads declarations, not a scan a script builds in Lua, which a
    // table can carry beside them: what was found is said, nothing is ruled out.
    expect(stated).toContain("could read from this table's scripts");
    expect(stated).toContain("was not checked");
    expect(stated).not.toMatch(/is not a pattern this build lacks/);
    await act(async () => { confirm.props.onOK(); });
    await waitFor(() => expect(api.blockTable).toHaveBeenCalledWith(SHA, stated, 10));
  });

  it("answers the different-build guess where the scripts declare no pattern, without saying none is scanned", async () => {
    // Plain memory records, or scans a script builds in Lua that the static
    // reader does not count: either way zero declarations is all that is known.
    const { DIFFERENT_BUILD_EXPLANATION, NO_PATTERNS_SCANNED } = await import("../src/runtimeClient");
    api.checkTableScans.mockResolvedValueOnce({
      source: "file", present: [], missing: [], not_checked: [], patterns: 0,
      elapsed_ms: 0, reason: "no pattern declaration was found in this table's scripts", repairable: null, ambiguous: [],
    });
    api.blockTable.mockResolvedValue({});
    renderContent();
    const picker = await openPicker();
    await picker.props.onTableRefused(`“Lives” did not switch on: Cheat Engine ran it and it went straight back off. ${DIFFERENT_BUILD_EXPLANATION}`);
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });

    const stated = `“Lives” did not switch on: Cheat Engine ran it and it went straight back off. ${NO_PATTERNS_SCANNED}`;
    expect(confirm.props.strDescription).toContain(stated);
    expect(confirm.props.strDescription).not.toContain("different build");
    expect(confirm.props.strDescription).not.toMatch(/does not scan|scans for nothing/);
    await act(async () => { confirm.props.onOK(); });
    await waitFor(() => expect(api.blockTable).toHaveBeenCalledWith(SHA, stated, 10));
  });

  it("keeps the guess when the program could not be read, because that is not a table without patterns", async () => {
    const { DIFFERENT_BUILD_EXPLANATION } = await import("../src/runtimeClient");
    api.checkTableScans.mockResolvedValueOnce({
      source: "file", present: [], missing: [], not_checked: [], patterns: 3,
      elapsed_ms: 0, reason: "this game's program could not be read: denied", repairable: null, ambiguous: [],
    });
    renderContent();
    const picker = await openPicker();
    await picker.props.onTableRefused(`“Lives” did not switch on: Cheat Engine ran it and it went straight back off. ${DIFFERENT_BUILD_EXPLANATION}`);
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });
    expect(confirm.props.strDescription).toContain(DIFFERENT_BUILD_EXPLANATION);
  });

  it("says what makes room when the record list has none", async () => {
    // The advisory list is bounded and refuses rather than dropping somebody
    // else's decision. That refusal names a press the user can reach, and
    // throwing it away left them told that something failed and nothing they
    // could do about it.
    const full = "the list of tables that did not work is full; clear one under Advanced, Tables that did not work, to record another";
    api.blockTable.mockRejectedValue(new Error(full));
    api.setExecutionConsent.mockResolvedValue({});
    renderContent();
    const picker = await openPicker();
    await picker.props.onTableRefused("“Init” did not switch on.");
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });

    await act(async () => { confirm.props.onOK(); });

    await waitFor(() => expect(decky.toast).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.stringContaining("Tables that did not work"),
    })));
    // The table is still let go of, which is what the user actually asked for.
    await waitFor(() => expect(api.revokeTable).toHaveBeenCalledWith(10, SHA));
  });

  it("detaches and disarms through one command when the user stops using a table", async () => {
    api.blockTable.mockResolvedValue({});
    renderContent();
    const picker = await openPicker();
    await picker.props.onTableRefused("Init did not switch on.");
    const confirm = await waitFor(() => {
      const found = modalState.nodes.find((node: any) => node.type === DeckyConfirmModal);
      expect(found).toBeTruthy();
      return found;
    });
    await act(async () => { confirm.props.onOK(); });
    await waitFor(() => expect(api.revokeTable).toHaveBeenCalledWith(10, SHA));
    expect(api.setAutoload).not.toHaveBeenCalled();
    expect(api.saveProfile).not.toHaveBeenCalled();
    expect(await screen.findByText("No table selected")).toBeTruthy();
  });

  it("says on Home when the selected table is one recorded as not working", async () => {
    // Keeping the table is one of the two answers the refusal dialog offers,
    // and the same bytes can be marked while another game was playing them, so
    // a marked table can legitimately still be selected. It stays usable - the
    // record is advice, not a trust decision - but the row has to say so.
    api.listBlockedTables.mockResolvedValue({
      schema: 1, reason: null,
      tables: [{ sha256: SHA, reason: "“Init” did not switch on.", filename: "Game.CT", app_id: 10, game_name: "Game", game_version: null, recorded_at: 1, origins: [] }],
    });
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    // Nothing about the mark belongs to auto-load; leaving it armed would start
    // a launch this case never asked for.
    const snapshot = status();
    snapshot.profiles[0].autoload_enabled = false;
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();

    expect(await screen.findByText(/marked as not working/)).toBeTruthy();
    // Advice, never a refusal: the user who kept it keeps being able to run it.
    await waitFor(() => expect((screen.getByRole("button", { name: "Load table & start CE" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it.each(["unusable", "encrypted", "gone"] as const)(
      "never calls the selected table not working for a %s record", async (cause) => {
    // A condition of a download or of a source says nothing about the table
    // this game is using, and on Home it would read as "the table you are
    // playing does not work". It belongs to the row that download came from and
    // to the full list under Advanced.
    api.listBlockedTables.mockResolvedValue({
      schema: 1, reason: null,
      tables: [{ sha256: SHA, reason: "there is no table in it", filename: "Game.CT", app_id: 10,
        game_name: "Game", game_version: null, recorded_at: 1, origins: [], cause }],
    });
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    const snapshot = status();
    snapshot.profiles[0].autoload_enabled = false;
    api.getStatus.mockResolvedValue(snapshot);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect(api.listBlockedTables).toHaveBeenCalled());
    expect(screen.queryByText(/marked as not working/)).toBeNull();
  });

  it("re-reads the authority when the panel is shown again", async () => {
    // Work started by a press outlives the panel that started it. Steam
    // recreates this browser view when a game returns to the foreground, which
    // is what stopping Cheat Engine does, so on the target the withdrawal
    // landed 340 ms after the replacement panel had already read the profile.
    // Nothing polls status, so that panel offered Load table & start CE for an
    // authorization that no longer existed until the plugin was reloaded.
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    const cleared = status(true);
    cleared.profiles[0].table_sha256 = null;
    cleared.profiles[0].execution_consent_sha256 = null;

    await act(async () => { quickAccess.visible = false; quickAccess.listeners.forEach((notify) => notify()); });
    api.getStatus.mockResolvedValue(cleared);
    await act(async () => { quickAccess.visible = true; quickAccess.listeners.forEach((notify) => notify()); });

    expect(await screen.findByText("No table selected")).toBeTruthy();
  });

  it("says the panel is in view on mount and each time it comes back, which arms the update check", async () => {
    quickAccess.visible = true;
    api.getStatus.mockResolvedValue(status(true));
    renderContent();
    await waitFor(() => expect(api.notePanelOpened).toHaveBeenCalledTimes(1));

    await act(async () => { quickAccess.visible = false; quickAccess.listeners.forEach((notify) => notify()); });
    expect(api.notePanelOpened).toHaveBeenCalledTimes(1);
    await act(async () => { quickAccess.visible = true; quickAccess.listeners.forEach((notify) => notify()); });
    await waitFor(() => expect(api.notePanelOpened).toHaveBeenCalledTimes(2));
  });

  it.each([true, false])("reads its status again when the check the opening started has finished (checked=%s)", async (checked) => {
    // GitHub answering after the panel's own catch-up read: the open panel
    // has to hear the outcome of that check, and only of a check that ran.
    quickAccess.visible = true;
    const plain = status(true);
    const offered: any = status(true);
    offered.update = {
      current_version: "0.5.0", auto_check: true, latest_version: "0.5.1", update_available: true,
      checked_at: 1, last_error: null, page_url: "", last_result: null, recovery: null,
      install_supported: true, checking: false, operation: null,
    };
    let answer: (value: { ok: boolean; checked: boolean }) => void = () => undefined;
    api.notePanelOpened.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    api.getStatus.mockResolvedValue(plain);
    renderContent();
    await screen.findByText("Game.CT");
    await waitFor(() => expect(api.notePanelOpened).toHaveBeenCalledTimes(1));
    api.getStatus.mockResolvedValue(offered);
    const readsBefore = api.getStatus.mock.calls.length;
    await act(async () => { answer({ ok: true, checked }); });
    if (checked) {
      expect(await screen.findByText("Update to v0.5.1")).toBeTruthy();
    } else {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
      expect(api.getStatus.mock.calls.length).toBe(readsBefore);
    }
  });

  it("keeps the panel working when saying it is in view fails", async () => {
    quickAccess.visible = true;
    api.notePanelOpened.mockRejectedValueOnce(new Error("backend away"));
    api.getStatus.mockResolvedValue(status(true));
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
  });

  it("re-reads the authority on a panel that is created already visible", async () => {
    // Steam recreates the browser view while the quick-access panel is open, so
    // the replacement mounts with the loader already reporting `true` and never
    // sees a visibility transition at all. Its own first read races the write
    // the previous panel started, and the reread used to be skipped outright
    // because there was no status to compare against yet, which left the stale
    // authorization on screen for the rest of the session.
    const cleared = status(true);
    cleared.profiles[0].table_sha256 = null;
    cleared.profiles[0].execution_consent_sha256 = null;
    quickAccess.visible = true;
    // The first read is the one that raced the write; every later one sees it.
    api.getStatus.mockResolvedValueOnce(status(true));
    api.getStatus.mockResolvedValue(cleared);
    renderContent();

    // No visibility transition happens here at all, so the reread has to be
    // driven by the first status arriving while the panel is already on screen.
    await waitFor(() => expect(api.getStatus.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(steam.readAppDetails).toHaveBeenCalled());
    expect(await screen.findByText("No table selected")).toBeTruthy();
    expect(screen.queryByText("Game.CT")).toBeNull();
  });

  it("catches up on a write that lands after the panel has read twice", onFastClock(async () => {
    // The immediate reread is issued one round trip after the panel's own first
    // read, which is not a moment related to the write it is racing: on the
    // target the withdrawal landed 340 ms after the replacement panel had read
    // the profile, and two reads that close together both miss it. Nothing
    // rereads after that, because the panel was created visible and stays
    // visible, so the stale authorization survives for the rest of the session.
    const cleared = status(true);
    cleared.profiles[0].table_sha256 = null;
    cleared.profiles[0].execution_consent_sha256 = null;
    quickAccess.visible = true;
    // Both of the reads the panel makes for itself land before the write does.
    api.getStatus.mockResolvedValueOnce(status(true));
    api.getStatus.mockResolvedValueOnce(status(true));
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect(api.getStatus.mock.calls.length).toBe(2));
    // The panel it replaced commits its withdrawal only now, and this panel is
    // still visible, so no visibility change is ever going to tell it.
    api.getStatus.mockResolvedValue(cleared);

    expect(await screen.findByText("No table selected", undefined, { timeout: 5000 })).toBeTruthy();
    // Once, not repeatedly: the catch-up must not have become a poll.
    const settled = api.getStatus.mock.calls.length;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, PANEL_CATCH_UP_DELAY_MS * 2)); });
    expect(api.getStatus.mock.calls.length).toBe(settled);
  }), 15000);

  it("edits a table past the live budget as stored configuration, not as a live session", async () => {
    // Apply mutates and then re-reads every safe control to confirm, and both
    // exceed the same limit on a table this size, so a mutation that had
    // actually succeeded came back as a partial or unknown outcome. It is also
    // not "Cheat Engine is not running": the session is there and fine, and
    // saying otherwise sends the user looking for one.
    const big = { ...inspect, controls: Array.from({ length: MAX_LIVE_CONTROLS + 1 }, (_, index) => ({
      id: index + 1, description: `Cheat ${index + 1}`, path: [`Cheat ${index + 1}`], structure: [`Cheat ${index + 1}`],
      variable_type: "4 Bytes", kind: "value", group_header: false,
      has_assembler_script: false, dropdown_values: [], dropdown_read_only: false,
    })) };
    api.inspectTableSha.mockResolvedValue(big);
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));

    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);
    // The session is live, and the picker is told exactly why it cannot use it.
    expect(picker.props.live).toBe(true);
    expect(picker.props.liveUnavailableReason).toContain(String(MAX_LIVE_CONTROLS));
  });

  it("drives an ordinary table live, with no stored-only reason", async () => {
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));

    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);
    expect(picker.props.liveUnavailableReason).toBeNull();
  });

  it("asks once for one table, however many times Apply is refused", async () => {
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Configure cheats" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Configure cheats" }));
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === CheatSelectionModal)).toHaveLength(1));
    const picker = modalState.nodes.find((node: any) => node.type === CheatSelectionModal);

    await picker.props.onTableRefused("refused once");
    await picker.props.onTableRefused("refused again");

    // Every press refuses the same way; one dialog for one table is the message.
    await waitFor(() => expect(modalState.nodes.filter((node: any) => node.type === DeckyConfirmModal)).toHaveLength(1));
    expect(modalState.nodes.filter((node: any) => node.type === DeckyConfirmModal)).toHaveLength(1);
    expect(api.blockTable).not.toHaveBeenCalled();
  });

  it("stops its live sweep when the panel is dismissed", async () => {
    // A refresh walks every actionable record in chunks, which for a large
    // table is over a hundred bridge round-trips. Closing the panel used to
    // leave all of them running against a component that no longer exists: the
    // generation counter stopped the result being adopted, never the work.
    const view = renderContent();
    await waitFor(() => expect(runtimeClient.queryRuntimeControlsPartial).toHaveBeenCalledTimes(1));
    const signal = runtimeClient.queryRuntimeControlsPartial.mock.calls[0][3] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);

    view.unmount();

    expect(signal.aborted).toBe(true);
  });

  it("does not start a duplicate auto-load when the exact runtime is already connected", async () => {
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();
    expect(await screen.findByText("1 active")).toBeTruthy();
    await waitFor(() => expect(runtimeClient.queryRuntimeControlsPartial).toHaveBeenCalledTimes(1));

    expect(api.prepareSession).not.toHaveBeenCalled();
    expect(api.launchCEForGame).not.toHaveBeenCalled();
  });

  it("drops an automatic game selection as soon as the running-game context becomes ambiguous", onFastClock(async () => {
    const secondGame = { appId: 11, name: "Other", sortAs: "Other", isShortcut: false };
    steam.listRunningGames
      .mockResolvedValueOnce({ available: true, games: [game] })
      .mockResolvedValue({ available: true, games: [game, secondGame] });
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();

    await waitFor(() => expect(steam.listRunningGames.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    expect(await screen.findByText("No game selected")).toBeTruthy();
    expect(screen.getByText("2 games running; choose one")).toBeTruthy();
  }), 6000);

  it("keeps the Cheat Engine owner visible after an ambiguous observation clears the game context", onFastClock(async () => {
    // Ownership is launcher-global, so losing the game context must not lose it:
    // Home used to drop the owner, hide Stop and re-offer setup actions the
    // backend still had to reject.
    const secondGame = { appId: 11, name: "Other", sortAs: "Other", isShortcut: false };
    api.getCELaunchCapability.mockResolvedValue({
      ...launch, owned_launch_owners: [{ app_id: 10, state: "matched", recovered: true }],
    });
    steam.listRunningGames
      .mockResolvedValueOnce({ available: true, games: [game] })
      .mockResolvedValue({ available: true, games: [game, secondGame] });
    renderContent();
    expect(await screen.findByText("Game.CT")).toBeTruthy();

    await waitFor(() => expect(steam.listRunningGames.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    expect(await screen.findByText("No game selected")).toBeTruthy();
    expect(screen.getByTestId("ce-owned-elsewhere").textContent).toContain("Game");
    // The launcher-global snapshot is re-read on the detector cadence rather
    // than only when a game happens to be selected.
    await waitFor(() => expect(api.getCELaunchCapability).toHaveBeenCalledWith(null));
  }), 6000);

  it("refuses to attach at all when the game is running a known anti-cheat", onFastClock(async () => {
    // The observed process set already identified the launcher; it was used to
    // route around it and then discarded, so Start and Auto-load proceeded for
    // a game the documented boundary says to refuse. Nothing here touches the
    // anti-cheat itself.
    api.getCELaunchCapability.mockResolvedValue({
      ...launch,
      game: { ...launch.game, windows_executables: ["Game-Win64-Shipping.exe", "BELauncher.exe"] },
    });
    api.getRuntimeStatus.mockResolvedValue(noRuntime());
    renderContent();

    expect(await screen.findByText("Game.CT")).toBeTruthy();
    expect(await screen.findByText(/offline and single-player/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Load table & start CE" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(steam.listRunningGames.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 4000 });
    expect(api.launchCEForGame).not.toHaveBeenCalled();
  }), 6000);
});
