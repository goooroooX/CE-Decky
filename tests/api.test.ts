import { beforeEach, describe, expect, it, vi } from "vitest";

const shared = vi.hoisted(() => ({ calls: new Map<string, ReturnType<typeof vi.fn>>() }));
vi.mock("@decky/api", () => ({
  callable: (name: string) => {
    const call = shared.calls.get(name) ?? vi.fn();
    shared.calls.set(name, call);
    return call;
  },
}));

import { inspectTableSha } from "../src/api";
import { controlIsSwitch } from "../src/uiModel";

describe("a table's inspection", () => {
  const inspect = shared.calls.get("inspect_table_sha")!;
  beforeEach(() => inspect.mockReset());

  it("puts a borrowed list back on every record that borrows it, once", async () => {
    inspect.mockResolvedValue({
      sha256: "a".repeat(64),
      dropdown_lists: [[["0", "Sword"], ["1", "Axe"], ["2", "Bow"]]],
      controls: [
        { id: 1, kind: "dropdown", dropdown_values: [["5", "Own"], ["6", "List"]] },
        { id: 2, kind: "dropdown", dropdown_values: [], dropdown_list: 0 },
        { id: 3, kind: "dropdown", dropdown_values: [], dropdown_list: 0 },
      ],
    });

    const { controls, ...rest } = await inspectTableSha("a".repeat(64), 10);

    expect(inspect).toHaveBeenCalledWith("a".repeat(64), 10);
    expect(controls[0].dropdown_values).toEqual([["5", "Own"], ["6", "List"]]);
    expect(controls[1].dropdown_values).toEqual([["0", "Sword"], ["1", "Axe"], ["2", "Bow"]]);
    expect(controls[2].dropdown_values).toBe(controls[1].dropdown_values);
    expect(controls[1]).not.toHaveProperty("dropdown_list");
    expect(rest).not.toHaveProperty("dropdown_lists");
  });

  it("takes an inspection with no borrowed list as it is", async () => {
    inspect.mockResolvedValue({ controls: [{ id: 1, kind: "value", dropdown_values: [], switch_on_value: "1", switch_off_value: "0" }] });
    const { controls } = await inspectTableSha("a".repeat(64));
    expect(controlIsSwitch(controls[0])).toBe(true);
  });
});
