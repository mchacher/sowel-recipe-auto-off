// ============================================================
// Auto-off timer recipe — external package
// ============================================================
//
// Turns each selected equipment back off a set time after it was turned
// on, whatever turned it on (UI, button, another recipe). Each equipment
// has its own timer.
//
// "On" and "off" follow the equipment's meaning, not the relay:
// - a pilot-wire heater (`heater`) is on in comfort, which is relay OFF,
//   and is turned off by switching it to eco, which is relay ON;
// - every other type is on when its `state` is ON. A light on several modules
//   is turned off whole (Sowel 1.109.0 and later).
//
// Rules:
// - turned off before the end (by hand or otherwise): the timer is dropped;
// - a repeated "on" report while on changes nothing: the countdown runs
//   from the first turn-on;
// - Sowel restart: the deadline is persisted and resumed; an equipment
//   found on with no known deadline gets a full countdown.

// --- Minimal RecipeContext shape (injected by Sowel core at runtime) ---

interface EquipmentDetails {
  id: string;
  name: string;
  type: string;
  dataBindings: Array<{ alias: string }>;
  orderBindings: Array<{ alias: string; category?: string; enumValues?: string[] }>;
}

export interface RecipeContext {
  eventBus: {
    onType(type: string, handler: (event: Record<string, unknown>) => void): () => void;
  };
  equipmentManager: {
    getByIdWithDetails(id: string): EquipmentDetails | null;
    getDataBindingsWithValues(id: string): Array<{ alias: string; value: unknown }>;
    executeOrder(equipmentId: string, alias: string, value: unknown): Promise<void>;
  };
  zoneManager: {
    getById(id: string): { id: string; name: string } | null;
  };
  logger: {
    error(obj: Record<string, unknown>, msg?: string): void;
  };
  state: {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    delete(key: string): void;
  };
  log: (message: string, level?: "info" | "warn" | "error") => void;
  helpers: {
    turnOffLights?(lightIds: string[], ctx: RecipeContext): string[];
    parseDuration(value: unknown): number;
    formatDuration(ms: number): string;
  };
}

interface RecipeSlotDef {
  id: string;
  name: string;
  description: string;
  type: "zone" | "equipment" | "number" | "duration" | "time" | "boolean" | "text" | "data-key";
  required: boolean;
  list?: boolean;
  defaultValue?: unknown;
  constraints?: {
    equipmentType?: string | string[];
    min?: number;
    max?: number;
    crossZone?: boolean;
    includeDescendants?: boolean;
  };
}

interface RecipeLangPack {
  name: string;
  description: string;
  slots?: Record<string, { name: string; description: string }>;
}

interface RecipeDefinition {
  id: string;
  name: string;
  description: string;
  slots: RecipeSlotDef[];
  i18n?: Record<string, RecipeLangPack>;
  validate(params: Record<string, unknown>, ctx: RecipeContext): void;
  createInstance(params: Record<string, unknown>, ctx: RecipeContext): { stop(): void };
}

// ============================================================
// Constants and helpers
// ============================================================

export const SUPPORTED_TYPES = [
  "heater",
  "light_onoff",
  "light_dimmable",
  "light_color",
  "switch",
  "water_heater",
  "water_valve",
];

/** What Sowel calls the order that switches a light, before 1.109.0 and since. */
const SWITCH_CATEGORIES = ["light_toggle", "toggle_power"];

const DEFAULT_DURATION = "30m";

/** Persisted state key: { [equipmentId]: ISO deadline }. */
const DEADLINES_KEY = "deadlines";

function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((id): id is string => typeof id === "string" && id !== "");
  if (typeof value === "string" && value.length > 0) return value.split(",").filter(Boolean);
  return [];
}

function isRelayOn(value: unknown): boolean {
  return value === true || String(value).toUpperCase() === "ON";
}

/** Whether the equipment is "on" in the user's sense. Unknown value → null. */
export function isActive(type: string, value: unknown): boolean | null {
  if (value === undefined || value === null || value === "") return null;
  const relayOn = isRelayOn(value);
  return type === "heater" ? !relayOn : relayOn;
}

// ============================================================
// Recipe definition
// ============================================================

export function createRecipe(): RecipeDefinition {
  return {
    id: "auto-off",
    name: "Auto-off timer",
    description:
      "Turns an equipment back off a set time after it was turned on, whoever turned it on. A pilot-wire heater goes back to eco.",
    slots: [
      {
        id: "zone",
        name: "Zone",
        description: "Zone of the equipments",
        type: "zone",
        required: true,
      },
      {
        id: "equipments",
        name: "Equipments",
        description: "Equipments to turn back off. Each one has its own timer.",
        type: "equipment",
        required: true,
        list: true,
        constraints: { equipmentType: SUPPORTED_TYPES, includeDescendants: true },
      },
      {
        id: "duration",
        name: "Duration",
        description: "Time after turn-on before the equipment is turned back off",
        type: "duration",
        required: true,
        defaultValue: DEFAULT_DURATION,
      },
    ],
    i18n: {
      fr: {
        name: "Minuterie",
        description:
          "Éteint un équipement un temps donné après son allumage, quelle qu'en soit l'origine. Un radiateur fil pilote repasse en éco.",
        slots: {
          zone: { name: "Zone", description: "Zone des équipements" },
          equipments: {
            name: "Équipements",
            description: "Équipements à éteindre. Chacun a sa propre minuterie.",
          },
          duration: {
            name: "Durée",
            description: "Temps après l'allumage avant d'éteindre l'équipement",
          },
        },
      },
    },

    validate(params, ctx) {
      const zoneId = params.zone;
      if (typeof zoneId !== "string" || !zoneId) throw new Error("Zone is required");
      if (!ctx.zoneManager.getById(zoneId)) throw new Error("Zone not found");

      const ids = normalizeStringArray(params.equipments);
      if (ids.length === 0) throw new Error("At least one equipment is required");
      for (const id of ids) {
        const eq = ctx.equipmentManager.getByIdWithDetails(id);
        if (!eq) throw new Error(`Equipment ${id} not found`);
        if (!SUPPORTED_TYPES.includes(eq.type)) {
          throw new Error(`"${eq.name}" (${eq.type}) is not supported by this recipe`);
        }
        if (!eq.orderBindings.some((o) => o.alias === "state")) {
          throw new Error(`"${eq.name}" has no "state" order`);
        }
        if (!eq.dataBindings.some((d) => d.alias === "state")) {
          throw new Error(`"${eq.name}" has no "state" data`);
        }
      }

      const ms = ctx.helpers.parseDuration(params.duration ?? DEFAULT_DURATION);
      if (!Number.isFinite(ms) || ms <= 0) throw new Error("Duration must be > 0");
    },

    createInstance(params, ctx) {
      const ids = normalizeStringArray(params.equipments);
      const durationMs = ctx.helpers.parseDuration(params.duration ?? DEFAULT_DURATION);
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      const lastActive = new Map<string, boolean | null>();
      const unsubs: Array<() => void> = [];
      let stopped = false;

      // --- Equipment helpers ---

      function details(id: string): EquipmentDetails | null {
        try {
          return ctx.equipmentManager.getByIdWithDetails(id);
        } catch {
          return null;
        }
      }

      function nameOf(id: string): string {
        return details(id)?.name ?? id;
      }

      function currentActive(id: string): boolean | null {
        const eq = details(id);
        if (!eq) return null;
        try {
          const b = ctx.equipmentManager.getDataBindingsWithValues(id).find((x) => x.alias === "state");
          return isActive(eq.type, b?.value);
        } catch {
          return null;
        }
      }

      /** Order value that turns the equipment off (eco for a heater). */
      function offOrderValue(eq: EquipmentDetails): string {
        const target = eq.type === "heater" ? "on" : "off";
        const order = eq.orderBindings.find((o) => o.alias === "state");
        return order?.enumValues?.find((v) => v.toLowerCase() === target) ?? target.toUpperCase();
      }

      /**
       * A light on several modules, through the core's helper: since Sowel
       * 1.109.0 it switches them all, where the `state` order switches one. An
       * older helper sends the light's first switch alone.
       *
       * False: `state` is still to be sent. The light has one switch, or the
       * helper found none, or its first one is not `state`.
       */
      function turnOffModules(eq: EquipmentDetails): boolean {
        const switches = eq.orderBindings.filter((o) => SWITCH_CATEGORIES.includes(o.category ?? ""));
        if (!eq.type.startsWith("light_") || switches.length < 2 || !ctx.helpers.turnOffLights) return false;
        const errors = ctx.helpers.turnOffLights([eq.id], ctx);
        return errors.length === 0 && switches[0].alias === "state";
      }

      // --- Persisted deadlines ---

      function readDeadlines(): Record<string, string> {
        const raw = ctx.state.get(DEADLINES_KEY);
        return raw && typeof raw === "object" ? { ...(raw as Record<string, string>) } : {};
      }

      function setDeadline(id: string, iso: string | null): void {
        const all = readDeadlines();
        if (iso) all[id] = iso;
        else delete all[id];
        ctx.state.set(DEADLINES_KEY, all);
      }

      // --- Timers ---

      function cancel(id: string): void {
        const t = timers.get(id);
        if (t) clearTimeout(t);
        timers.delete(id);
        setDeadline(id, null);
      }

      function turnOff(id: string): void {
        timers.delete(id);
        setDeadline(id, null);
        if (stopped) return;
        const eq = details(id);
        if (!eq) {
          ctx.log(`Equipment ${id} not found, nothing turned off`, "warn");
          return;
        }
        const value = offOrderValue(eq);
        const what = eq.type === "heater" ? "back to eco" : "turned off";
        const done = () => ctx.log(`${eq.name} ${what} after ${ctx.helpers.formatDuration(durationMs)}`);
        if (turnOffModules(eq)) {
          done();
          return;
        }
        ctx.equipmentManager
          .executeOrder(id, "state", value)
          .then(done)
          .catch((err: unknown) => {
            ctx.logger.error({ err, equipmentId: id }, "Auto-off order failed");
            ctx.log(`${eq.name} could not be turned off: ${err instanceof Error ? err.message : String(err)}`, "error");
          });
      }

      function arm(id: string, ms: number): void {
        const t = timers.get(id);
        if (t) clearTimeout(t);
        timers.set(
          id,
          setTimeout(() => turnOff(id), ms),
        );
        setDeadline(id, new Date(Date.now() + ms).toISOString());
      }

      // --- Start: resume persisted deadlines, arm equipments found on ---

      const persisted = readDeadlines();
      ctx.state.set(DEADLINES_KEY, {}); // drop deadlines of equipments no longer selected
      for (const id of ids) {
        const active = currentActive(id);
        lastActive.set(id, active);
        const deadline = Date.parse(persisted[id] ?? "");
        if (active !== true) continue;
        if (Number.isFinite(deadline)) {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            arm(id, remaining);
            ctx.log(`${nameOf(id)}: timer resumed, ${ctx.helpers.formatDuration(remaining)} left`);
          } else {
            turnOff(id);
          }
        } else {
          arm(id, durationMs);
          ctx.log(`${nameOf(id)} is on: turned off in ${ctx.helpers.formatDuration(durationMs)}`);
        }
      }

      // --- Watch the equipments' state ---

      unsubs.push(
        ctx.eventBus.onType("equipment.data.changed", (event) => {
          try {
            if (stopped) return;
            const id = event.equipmentId;
            if (typeof id !== "string" || !ids.includes(id)) return;
            if (event.alias !== "state") return;
            const eq = details(id);
            if (!eq) return;
            const active = isActive(eq.type, event.value);
            if (active === null) return;
            const was = lastActive.get(id) ?? null;
            lastActive.set(id, active);
            if (active === was) return; // a re-report, not a transition

            if (active) {
              arm(id, durationMs);
              ctx.log(`${eq.name} turned on: turned off in ${ctx.helpers.formatDuration(durationMs)}`);
            } else if (timers.has(id)) {
              cancel(id);
              ctx.log(`${eq.name} turned off before the end: timer dropped`);
            }
          } catch (err) {
            ctx.logger.error({ err }, "Error in auto-off state handler");
          }
        }),
      );

      return {
        stop() {
          stopped = true;
          for (const t of timers.values()) clearTimeout(t);
          timers.clear();
          for (const u of unsubs.splice(0)) u();
          // Deadlines stay persisted so a restart resumes them.
        },
      };
    },
  };
}
