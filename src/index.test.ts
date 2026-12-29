import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecipe, isActive, isPilotModeActive, type RecipeContext } from "./index.js";

const MIN = 60_000;

interface FakeEq {
  id: string;
  name: string;
  type: string;
  state: unknown;
  enumValues?: string[];
  /** The aliases of its switches, by default `state` alone, without a category. */
  switches?: string[];
  /** Its bindings, when they are not the plain `state` ones. `state` is then the value of the first data. */
  data?: Array<{ alias: string; category?: string }>;
  orders?: Array<{ alias: string; category?: string; enumValues?: string[] }>;
}

function parseDuration(v: unknown): number {
  const m = /^(\d+)(s|m|h)$/.exec(String(v));
  if (!m) return NaN;
  return Number(m[1]) * { s: 1000, m: MIN, h: 60 * MIN }[m[2] as "s" | "m" | "h"];
}

function makeCtx(eqs: FakeEq[], persisted: Record<string, unknown> = {}) {
  const handlers: Array<(e: Record<string, unknown>) => void> = [];
  const store = new Map<string, unknown>(Object.entries(persisted));
  const orders: Array<{ id: string; alias: string; value: unknown }> = [];
  const logs: string[] = [];
  const byId = new Map(eqs.map((e) => [e.id, e]));
  const ctx: RecipeContext = {
    eventBus: {
      onType: (_t, h) => {
        handlers.push(h);
        return () => handlers.splice(handlers.indexOf(h), 1);
      },
    },
    equipmentManager: {
      getByIdWithDetails: (id) => {
        const e = byId.get(id);
        return e
          ? {
              id: e.id,
              name: e.name,
              type: e.type,
              dataBindings: e.data ?? [{ alias: "state" }],
              orderBindings: e.orders ?? (e.switches
                ? e.switches.map((alias) => ({ alias, category: "light_toggle", enumValues: e.enumValues }))
                : [{ alias: "state", enumValues: e.enumValues }]),
            }
          : null;
      },
      getDataBindingsWithValues: (id) => {
        const e = byId.get(id);
        return (e?.data ?? [{ alias: "state" }]).map((d, i) => ({ ...d, value: i === 0 ? e?.state : "ON" }));
      },
      executeOrder: async (id, alias, value) => {
        orders.push({ id, alias, value });
      },
    },
    zoneManager: { getById: (id) => (id === "z1" ? { id, name: "Salon" } : null) },
    logger: { error: () => {} },
    state: {
      get: (k) => store.get(k),
      set: (k, v) => void store.set(k, v),
      delete: (k) => void store.delete(k),
    },
    log: (m) => void logs.push(m),
    helpers: { parseDuration, formatDuration: (ms) => `${ms / MIN}m` },
  };
  /** Device report: updates the fake value and emits the event. */
  function report(id: string, value: unknown) {
    const e = byId.get(id)!;
    const alias = e.data?.[0].alias ?? "state";
    e.state = value;
    for (const h of [...handlers]) h({ type: "equipment.data.changed", equipmentId: id, alias, value });
  }
  return { ctx, store, orders, logs, report, handlers };
}

const heater = (state: unknown = "ON"): FakeEq => ({ id: "h1", name: "Radiateur", type: "heater", state });
const lamp = (state: unknown = "OFF"): FakeEq => ({ id: "l1", name: "Lampe", type: "light_onoff", state });

const MODES = ["comfort", "comfort_minus_1", "comfort_minus_2", "eco", "frost_protection", "off"];
const modeData = { alias: "pilot_wire_mode", category: "pilot_wire_mode" };
const modeOrder = { alias: "pilot_wire_mode", category: "set_pilot_wire_mode", enumValues: MODES };
/** A heater on a pilot-wire module: no `state`, as Sowel binds it. */
const pilot = (mode: unknown = "eco", over: Partial<FakeEq> = {}): FakeEq => ({
  id: "p1",
  name: "Rad SdB",
  type: "heater",
  state: mode,
  data: [modeData],
  orders: [modeOrder],
  ...over,
});

describe("isActive", () => {
  it("reads a heater as on in comfort (relay OFF)", () => {
    expect(isActive("heater", "OFF")).toBe(true);
    expect(isActive("heater", "ON")).toBe(false);
    expect(isActive("heater", false)).toBe(true);
  });
  it("reads other types on their relay", () => {
    expect(isActive("switch", "ON")).toBe(true);
    expect(isActive("switch", true)).toBe(true);
    expect(isActive("switch", "OFF")).toBe(false);
  });
  it("returns null on an unknown value", () => {
    expect(isActive("heater", null)).toBeNull();
    expect(isActive("switch", undefined)).toBeNull();
  });
});

describe("isPilotModeActive", () => {
  it("heats in the three comfort modes only, and knows no other value", () => {
    expect(MODES.map(isPilotModeActive)).toEqual([true, true, true, false, false, false]);
    for (const v of ["ON", "OFF", "", null, undefined, true]) expect(isPilotModeActive(v)).toBeNull();
  });
});

describe("validate", () => {
  const recipe = createRecipe();
  it("accepts a heater and a light", () => {
    const { ctx } = makeCtx([heater(), lamp()]);
    expect(() => recipe.validate({ zone: "z1", equipments: ["h1", "l1"], duration: "30m" }, ctx)).not.toThrow();
  });
  it("rejects an unsupported type", () => {
    const { ctx } = makeCtx([{ id: "s1", name: "Volet", type: "shutter", state: "OPEN" }]);
    expect(() => recipe.validate({ zone: "z1", equipments: ["s1"], duration: "30m" }, ctx)).toThrow(/not supported/);
  });
  describe("a heater on a pilot-wire module", () => {
    const check = (eq: FakeEq) => () =>
      recipe.validate({ zone: "z1", equipments: ["p1"], duration: "30m" }, makeCtx([eq]).ctx);

    it("is accepted without any `state`", () => {
      expect(check(pilot())).not.toThrow();
      expect(check(pilot("eco", { orders: [{ ...modeOrder, enumValues: undefined }] }))).not.toThrow();
    });
    it("is accepted by its aliases when the bindings carry no category", () => {
      const alias = { alias: "pilot_wire_mode" };
      expect(check(pilot("eco", { data: [alias], orders: [alias] }))).not.toThrow();
    });
    it("is refused without its order or its reading, even with a `state`", () => {
      const state = { alias: "state" };
      expect(check(pilot("eco", { orders: [state] }))).toThrow('"Rad SdB" has no pilot-wire mode order');
      expect(check(pilot("ON", { data: [state] }))).toThrow('"Rad SdB" has no pilot-wire mode reading');
    });
    it("is refused when it does not accept eco", () => {
      const orders = [{ ...modeOrder, enumValues: ["comfort", "off"] }];
      expect(check(pilot("off", { orders }))).toThrow('"Rad SdB" does not accept the eco mode');
    });
  });
  it("still asks a relay heater, and any other type, for `state`", () => {
    const check = (over: Partial<FakeEq>) => () =>
      recipe.validate({ zone: "z1", equipments: ["h1"] }, makeCtx([{ ...heater(), ...over }]).ctx);
    expect(check({ orders: [] })).toThrow('"Radiateur" has no "state" order');
    expect(check({ data: [] })).toThrow('"Radiateur" has no "state" data');
    expect(check({ type: "switch", data: [modeData], orders: [modeOrder] })).toThrow('has no "state" order');
  });
  it("rejects a missing zone, no equipment, a bad duration", () => {
    const { ctx } = makeCtx([heater()]);
    expect(() => recipe.validate({ zone: "nope", equipments: ["h1"] }, ctx)).toThrow(/Zone/);
    expect(() => recipe.validate({ zone: "z1", equipments: [] }, ctx)).toThrow(/At least one/);
    expect(() => recipe.validate({ zone: "z1", equipments: ["h1"], duration: "0m" }, ctx)).toThrow(/Duration/);
  });
});

describe("instance", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const start = (f: ReturnType<typeof makeCtx>, ids: string[], duration = "30m") =>
    createRecipe().createInstance({ zone: "z1", equipments: ids, duration }, f.ctx);

  it("sends a heater back to eco (relay ON) after the duration", async () => {
    const f = makeCtx([heater("ON")]);
    start(f, ["h1"]);
    f.report("h1", "OFF"); // comfort
    await vi.advanceTimersByTimeAsync(30 * MIN - 1);
    expect(f.orders).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.orders).toEqual([{ id: "h1", alias: "state", value: "ON" }]);
  });

  it("turns a light off with the order's own enum spelling", async () => {
    const f = makeCtx([{ ...lamp(), enumValues: ["on", "off"] }]);
    start(f, ["l1"], "5m");
    f.report("l1", "ON");
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(f.orders).toEqual([{ id: "l1", alias: "state", value: "off" }]);
  });

  describe("a light on several modules", () => {
    const pair = (switches: string[]): FakeEq => ({ ...lamp(), switches });
    /** What the core's helper sends: every module since Sowel 1.109, the first one before. */
    const helper = (f: ReturnType<typeof makeCtx>, aliases: string[], errors: string[] = []) => {
      f.ctx.helpers.turnOffLights = vi.fn((ids: string[]) => {
        for (const alias of aliases) f.orders.push({ id: ids[0], alias, value: "OFF" });
        return errors;
      });
      return f;
    };
    const sent = async (f: ReturnType<typeof makeCtx>) => {
      start(f, ["l1"], "5m");
      f.report("l1", "ON");
      await vi.advanceTimersByTimeAsync(5 * MIN);
      return f.orders.map((o) => o.alias);
    };

    it("turns every module off, through the core", async () => {
      const f = helper(makeCtx([pair(["state", "state_2"])]), ["state_2", "state"]);
      expect(await sent(f)).toEqual(["state_2", "state"]);
      expect(f.logs.at(-1)).toBe("Lampe turned off after 5m");
    });

    it("on an older Sowel, sends `state` once, as before", async () => {
      expect(await sent(helper(makeCtx([pair(["state", "state_2"])]), ["state"]))).toEqual(["state"]);
      expect(await sent(makeCtx([pair(["state", "state_2"])]))).toEqual(["state"]);
    });

    it("still sends `state` when the core's first switch is another one, or finds none", async () => {
      expect(await sent(helper(makeCtx([pair(["power1", "state"])]), ["power1"]))).toEqual(["power1", "state"]);
      expect(await sent(helper(makeCtx([pair(["state", "state_2"])]), [], ["none"]))).toEqual(["state"]);
    });

    it("leaves a light with one switch, and any other type, to their own order", async () => {
      const one = helper(makeCtx([pair(["state"])]), []);
      expect(await sent(one)).toEqual(["state"]);
      const plug = helper(makeCtx([{ ...pair(["state", "state_2"]), type: "switch" }]), []);
      expect(await sent(plug)).toEqual(["state"]);
    });
  });

  describe("a heater on a pilot-wire module", () => {
    const eco = { id: "p1", alias: "pilot_wire_mode", value: "eco" };

    it.each(["comfort", "comfort_minus_1", "comfort_minus_2"])("goes back to eco after %s", async (mode) => {
      const f = makeCtx([pilot("eco")]);
      start(f, ["p1"]);
      f.report("p1", mode);
      await vi.advanceTimersByTimeAsync(30 * MIN - 1);
      expect(f.orders).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.orders).toEqual([eco]);
      expect(f.logs.at(-1)).toBe("Rad SdB back to eco after 30m");
    });

    it.each(["eco", "frost_protection", "off"])("drops the timer when set to %s by hand", async (mode) => {
      const f = makeCtx([pilot("eco")]);
      start(f, ["p1"]);
      f.report("p1", "comfort");
      await vi.advanceTimersByTimeAsync(10 * MIN);
      f.report("p1", mode);
      await vi.advanceTimersByTimeAsync(60 * MIN);
      expect(f.orders).toEqual([]);
      expect(f.store.get("deadlines")).toEqual({});
    });

    it("keeps the countdown from one comfort mode to another, and on an unknown value", async () => {
      const f = makeCtx([pilot("eco")]);
      start(f, ["p1"]);
      f.report("p1", "comfort");
      await vi.advanceTimersByTimeAsync(20 * MIN);
      f.report("p1", "comfort_minus_1");
      f.report("p1", "boost");
      f.report("p1", null);
      await vi.advanceTimersByTimeAsync(10 * MIN);
      expect(f.orders).toEqual([eco]);
    });

    it("neither reads nor commands a `state` bound next to the mode", async () => {
      const state = { alias: "state", category: "toggle_power" };
      const f = makeCtx([pilot("eco", { data: [modeData, { alias: "state" }], orders: [state, modeOrder] })]);
      start(f, ["p1"]);
      for (const h of f.handlers) h({ equipmentId: "p1", alias: "state", value: "OFF" });
      await vi.advanceTimersByTimeAsync(60 * MIN);
      expect(f.orders).toEqual([]);
      f.report("p1", "comfort");
      for (const h of f.handlers) h({ equipmentId: "p1", alias: "state", value: "ON" });
      await vi.advanceTimersByTimeAsync(30 * MIN);
      expect(f.orders).toEqual([eco]);
    });

    it("follows the aliases of its own bindings", async () => {
      const f = makeCtx([
        pilot("eco", { data: [{ ...modeData, alias: "mode" }], orders: [{ ...modeOrder, alias: "set_mode" }] }),
      ]);
      start(f, ["p1"]);
      f.report("p1", "comfort");
      await vi.advanceTimersByTimeAsync(30 * MIN);
      expect(f.orders).toEqual([{ ...eco, alias: "set_mode" }]);
    });

    it("resumes its deadline after a restart, and arms when found in comfort", async () => {
      const deadline = new Date(Date.now() + 5 * MIN).toISOString();
      const resumed = makeCtx([pilot("comfort")], { deadlines: { p1: deadline } });
      start(resumed, ["p1"]);
      const found = makeCtx([pilot("comfort_minus_2")]);
      start(found, ["p1"]);
      const idle = makeCtx([pilot("frost_protection")]);
      start(idle, ["p1"]);
      await vi.advanceTimersByTimeAsync(5 * MIN);
      expect([resumed.orders, found.orders]).toEqual([[eco], []]);
      await vi.advanceTimersByTimeAsync(25 * MIN);
      expect([found.orders, idle.orders]).toEqual([[eco], []]);
    });
  });

  it("drops the timer when turned off before the end", async () => {
    const f = makeCtx([heater("ON")]);
    start(f, ["h1"]);
    f.report("h1", "OFF");
    await vi.advanceTimersByTimeAsync(10 * MIN);
    f.report("h1", "ON"); // back to eco by hand
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(f.orders).toEqual([]);
    expect(f.store.get("deadlines")).toEqual({});
  });

  it("keeps counting from the first turn-on on a repeated on report", async () => {
    const f = makeCtx([lamp()]);
    start(f, ["l1"], "30m");
    f.report("l1", "ON");
    await vi.advanceTimersByTimeAsync(20 * MIN);
    f.report("l1", "ON");
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(f.orders).toHaveLength(1);
  });

  it("restarts the countdown after an off then on", async () => {
    const f = makeCtx([lamp()]);
    start(f, ["l1"], "30m");
    f.report("l1", "ON");
    await vi.advanceTimersByTimeAsync(20 * MIN);
    f.report("l1", "OFF");
    f.report("l1", "ON");
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(f.orders).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(f.orders).toHaveLength(1);
  });

  it("keeps one timer per equipment", async () => {
    const f = makeCtx([heater("ON"), lamp()]);
    start(f, ["h1", "l1"], "30m");
    f.report("h1", "OFF");
    await vi.advanceTimersByTimeAsync(10 * MIN);
    f.report("l1", "ON");
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(f.orders).toEqual([{ id: "h1", alias: "state", value: "ON" }]);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(f.orders.map((o) => o.id)).toEqual(["h1", "l1"]);
  });

  it("arms a full countdown for an equipment found on at start", async () => {
    const f = makeCtx([heater("OFF")]); // already in comfort
    start(f, ["h1"], "30m");
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(f.orders).toEqual([{ id: "h1", alias: "state", value: "ON" }]);
  });

  it("does nothing at start for an equipment that is off", async () => {
    const f = makeCtx([heater("ON")]);
    start(f, ["h1"]);
    await vi.advanceTimersByTimeAsync(120 * MIN);
    expect(f.orders).toEqual([]);
  });

  it("resumes a persisted deadline after a restart", async () => {
    const deadline = new Date(Date.now() + 5 * MIN).toISOString();
    const f = makeCtx([heater("OFF")], { deadlines: { h1: deadline } });
    start(f, ["h1"], "30m");
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(f.orders).toHaveLength(1);
  });

  it("turns off at once when the persisted deadline has passed", async () => {
    const deadline = new Date(Date.now() - MIN).toISOString();
    const f = makeCtx([heater("OFF")], { deadlines: { h1: deadline, gone: deadline } });
    start(f, ["h1"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.orders).toHaveLength(1);
    expect(f.store.get("deadlines")).toEqual({});
  });

  it("stop() clears timers and listeners but keeps the deadlines", async () => {
    const f = makeCtx([lamp()]);
    const inst = start(f, ["l1"]);
    f.report("l1", "ON");
    inst.stop();
    inst.stop(); // idempotent
    expect(f.handlers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(f.orders).toEqual([]);
    expect(Object.keys(f.store.get("deadlines") as object)).toEqual(["l1"]);
  });

  it("ignores other equipments, other aliases and unknown values", async () => {
    const f = makeCtx([lamp()]);
    start(f, ["l1"]);
    for (const h of f.handlers) {
      h({ equipmentId: "x", alias: "state", value: "ON" });
      h({ equipmentId: "l1", alias: "brightness", value: 100 });
      h({ equipmentId: "l1", alias: "state", value: null });
    }
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(f.orders).toEqual([]);
  });

  it("logs an error when the order fails, without throwing", async () => {
    const f = makeCtx([lamp()]);
    f.ctx.equipmentManager.executeOrder = async () => {
      throw new Error("offline");
    };
    start(f, ["l1"], "1m");
    f.report("l1", "ON");
    await vi.advanceTimersByTimeAsync(MIN);
    expect(f.logs.some((l) => l.includes("could not be turned off: offline"))).toBe(true);
  });
});
