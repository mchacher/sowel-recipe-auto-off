import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRecipe, isActive, type RecipeContext } from "./index.js";

const MIN = 60_000;

interface FakeEq {
  id: string;
  name: string;
  type: string;
  state: unknown;
  enumValues?: string[];
  /** The aliases of its switches, by default `state` alone, without a category. */
  switches?: string[];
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
              dataBindings: [{ alias: "state" }],
              orderBindings: e.switches
                ? e.switches.map((alias) => ({ alias, category: "light_toggle", enumValues: e.enumValues }))
                : [{ alias: "state", enumValues: e.enumValues }],
            }
          : null;
      },
      getDataBindingsWithValues: (id) => [{ alias: "state", value: byId.get(id)?.state }],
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
    e.state = value;
    for (const h of [...handlers]) h({ type: "equipment.data.changed", equipmentId: id, alias: "state", value });
  }
  return { ctx, store, orders, logs, report, handlers };
}

const heater = (state: unknown = "ON"): FakeEq => ({ id: "h1", name: "Radiateur", type: "heater", state });
const lamp = (state: unknown = "OFF"): FakeEq => ({ id: "l1", name: "Lampe", type: "light_onoff", state });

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
