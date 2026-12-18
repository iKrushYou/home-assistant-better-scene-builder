/**
 * Scene Builder panel.
 *
 * A room-first scene editor for Home Assistant, laid out like scenes in the
 * Apple Home app:
 *
 *  - Scenes: a grid of your scenes plus "New scene".
 *  - Customize: the scene's accessories as tiles grouped by room, each showing
 *    its target state. Tapping a tile's icon toggles it; tapping the tile opens
 *    a control sheet (brightness, color, temperature, modes, ...). Preview
 *    applies the scene without saving; Revert undoes the preview.
 *  - Accessories: every accessory as a tile grouped by room. Tap to check it
 *    off, or select a whole room, then Done.
 *
 * Adding an accessory seeds its target from its current live state. Scenes are
 * read and written through the same REST endpoints the built-in editor uses,
 * so they live in scenes.yaml.
 *
 * Zero build step: plain custom element loaded as an ES module. Relies only on
 * the `hass` object Home Assistant injects into custom panels.
 */

// Domains worth putting in a scene. Everything else is filtered out of the
// picker so the lists stay signal-heavy.
const SCENE_DOMAINS = new Set([
  "light",
  "switch",
  "fan",
  "cover",
  "climate",
  "media_player",
  "input_boolean",
  "input_number",
  "input_select",
  "humidifier",
  "lock",
  "select",
  "number",
  "siren",
  "water_heater",
  "vacuum",
  "valve",
  "remote",
]);

// Per-domain allowlist of settable attributes to seed from live state.
const DOMAIN_ATTRS = {
  light: [
    "brightness",
    "color_mode",
    "color_temp_kelvin",
    "color_temp",
    "rgb_color",
    "rgbw_color",
    "rgbww_color",
    "xy_color",
    "hs_color",
    "effect",
  ],
  cover: ["current_position", "current_tilt_position"],
  climate: [
    "temperature",
    "target_temp_high",
    "target_temp_low",
    "fan_mode",
    "preset_mode",
    "humidity",
    "swing_mode",
  ],
  media_player: ["volume_level", "source", "is_volume_muted"],
  fan: ["percentage", "preset_mode", "oscillating", "direction"],
  humidifier: ["humidity", "mode"],
  water_heater: ["temperature", "operation_mode"],
  vacuum: ["fan_speed"],
};

const UNASSIGNED = "__unassigned__";
const COLOR_MODES = ["rgb", "rgbw", "rgbww", "hs", "xy"];
// Domains whose primary control is an on/off (or lock) switch in the card head.
const SWITCH_DOMAINS = new Set([
  "light",
  "switch",
  "input_boolean",
  "fan",
  "humidifier",
  "siren",
  "remote",
]);

// Fallback icons per domain, used when the entity has no icon of its own.
const DOMAIN_ICONS = {
  light: "mdi:lightbulb",
  switch: "mdi:toggle-switch-variant",
  fan: "mdi:fan",
  cover: "mdi:window-shutter",
  climate: "mdi:thermostat",
  media_player: "mdi:cast",
  input_boolean: "mdi:toggle-switch",
  input_number: "mdi:ray-vertex",
  input_select: "mdi:format-list-bulleted",
  humidifier: "mdi:air-humidifier",
  lock: "mdi:lock",
  select: "mdi:format-list-bulleted",
  number: "mdi:ray-vertex",
  siren: "mdi:bullhorn",
  water_heater: "mdi:water-boiler",
  vacuum: "mdi:robot-vacuum",
  valve: "mdi:valve",
  remote: "mdi:remote-tv",
};

/** Best icon for an entity: its own icon, else a domain default. */
function iconFor(eid, stateObj) {
  const own = stateObj && stateObj.attributes && stateObj.attributes.icon;
  return own || DOMAIN_ICONS[eid.split(".")[0]] || "mdi:eye";
}

const HEAT_COLOR = "#ff9500";
const COOL_COLOR = "#0a84ff";

/**
 * The icon for a tile or sheet. A thermostat in Heat/Cool gets a split icon,
 * Cool blue on the top-left half and Heat orange on the bottom-right, the same
 * as the thermostat tiles on the dashboards.
 */
function iconHtml(eid, stateObj, t) {
  const icon = escapeAttr(iconFor(eid, stateObj));
  if (eid.startsWith("climate.") && t && t.state === "heat_cool")
    return `<span class="split-icon"><ha-icon class="half cool" icon="${icon}"></ha-icon><ha-icon class="half heat" icon="${icon}"></ha-icon></span>`;
  return `<ha-icon icon="${icon}"></ha-icon>`;
}

// ---- state capture / sanitize -------------------------------------------

/** Seed a scene target from an entity's current live state. */
function captureState(stateObj) {
  const domain = stateObj.entity_id.split(".")[0];
  const attrs = stateObj.attributes || {};
  const out = { state: stateObj.state };
  for (const key of DOMAIN_ATTRS[domain] || []) {
    const v = attrs[key];
    if (v !== undefined && v !== null) out[key] = v;
  }
  // No stateObj here: keep both climate setpoint forms in the captured target so
  // switching modes in the editor still has the device's real low/high values.
  // They're pruned when the scene is saved or previewed.
  return sanitizeTarget(stateObj.entity_id, out);
}

// Climate feature bits (ClimateEntityFeature).
const CLIMATE_TARGET_TEMP = 1;
const CLIMATE_TARGET_RANGE = 2;

/**
 * Whether a climate target uses a low/high range instead of one temperature:
 * range-only thermostats always do, and thermostats that support both use the
 * range in heat_cool mode.
 */
function climateUsesRange(t, attrs) {
  const feat = (attrs && attrs.supported_features) || 0;
  if (!(feat & CLIMATE_TARGET_RANGE)) return false;
  return !(feat & CLIMATE_TARGET_TEMP) || t.state === "heat_cool";
}

/**
 * Clean a (possibly edited) target before saving or previewing: drop
 * attributes that make no sense for the state, and resolve conflicting light
 * color and climate setpoint representations. `stateObj` is the entity's live
 * state, used to read its supported features; it may be missing.
 */
function sanitizeTarget(entityId, target, stateObj) {
  const domain = entityId.split(".")[0];
  const out = { ...target };

  // "Don't set" in a dropdown stores "". A preset_mode of "none"/null is a
  // device's idle indicator, not a settable target - keeping it makes the scene
  // call set_preset_mode with an invalid value (e.g. "Preset mode none is not
  // valid"). Drop both.
  for (const key of ["preset_mode", "fan_mode", "swing_mode", "source"]) {
    if (out[key] == null || out[key] === "") delete out[key];
  }
  if (out.preset_mode != null && String(out.preset_mode).toLowerCase() === "none")
    delete out.preset_mode;

  if (domain === "climate" && isActivePreset(out.preset_mode)) {
    applyPresetMode(out, stateObj);
  } else if (domain === "climate" && stateObj) {
    if (climateUsesRange(out, stateObj.attributes)) {
      delete out.temperature;
    } else {
      delete out.target_temp_low;
      delete out.target_temp_high;
    }
  }

  if (domain === "light") {
    if (out.state !== "on") return { state: out.state };
    if (out.color_mode === "color_temp") {
      delete out.rgb_color;
      delete out.rgbw_color;
      delete out.rgbww_color;
      delete out.xy_color;
      delete out.hs_color;
    } else if (out.color_mode && !["brightness", "onoff"].includes(out.color_mode)) {
      delete out.color_temp;
      delete out.color_temp_kelvin;
    }
  }

  if (domain === "cover" && typeof out.current_position === "number") {
    out.state = out.current_position > 0 ? "open" : "closed";
  }

  return out;
}

// ---- summaries -------------------------------------------------------------

const cap = (s) => {
  const str = String(s ?? "").replace(/_/g, " ");
  return str.charAt(0).toUpperCase() + str.slice(1);
};

/** Readable form of a raw mode or option value ("heat_cool" -> "Heat/Cool"). */
const SPECIAL_LABELS = { heat_cool: "Heat/Cool", fan_only: "Fan only", dry: "Dry", auto: "Auto" };
const prettyValue = (v) => SPECIAL_LABELS[String(v)] ?? cap(v);

/** A climate preset that takes over the setpoints, e.g. "away". */
const isActivePreset = (p) => p != null && p !== "" && String(p).toLowerCase() !== "none";

/**
 * With a preset like Away, the scene sets only the mode and the preset. The
 * mode is Heat/Cool where the thermostat has it, which is what the
 * Mini-split Thermostat's Away runs in (it also saves the mode it had before,
 * to return to when Away ends). Setpoints are left out so they can't
 * overwrite the preset's own.
 */
function applyPresetMode(t, stateObj) {
  const modes = (stateObj && stateObj.attributes.hvac_modes) || [];
  if (modes.includes("heat_cool")) t.state = "heat_cool";
  else if (t.state === "off") t.state = modes.find((m) => m !== "off") || t.state;
  delete t.temperature;
  delete t.target_temp_low;
  delete t.target_temp_high;
}

/** One-line description of a target (or live) state, shown on a tile. */
function stateSummary(eid, t) {
  const domain = eid.split(".")[0];
  const pct = (v, max = 1) => `${Math.round((v / max) * 100)}%`;
  if (t.state === "unavailable" || t.state === "unknown") return cap(t.state);
  switch (domain) {
    case "light":
      if (t.state !== "on") return "Off";
      return t.brightness != null ? pct(t.brightness, 255) : "On";
    case "fan":
      if (t.state !== "on") return "Off";
      if (t.preset_mode) return cap(t.preset_mode);
      return t.percentage != null ? `${t.percentage}%` : "On";
    case "humidifier":
      if (t.state !== "on") return "Off";
      return t.humidity != null ? `On, ${t.humidity}%` : "On";
    case "lock":
      return cap(t.state);
    case "cover":
      if (t.current_position != null)
        return t.current_position === 0 ? "Closed" : `${t.current_position}% open`;
      return cap(t.state);
    case "climate": {
      // A preset such as Away sets its own temperatures, so it's the headline.
      if (isActivePreset(t.preset_mode)) return prettyValue(t.preset_mode);
      if (t.state === "off") return "Off";
      const mode = prettyValue(t.state);
      if (t.target_temp_low != null && t.target_temp_high != null && t.temperature == null)
        return `${mode}, ${t.target_temp_low}-${t.target_temp_high}°`;
      if (t.state === "heat_cool" && t.target_temp_low != null && t.target_temp_high != null)
        return `${mode}, ${t.target_temp_low}-${t.target_temp_high}°`;
      return t.temperature != null ? `${mode}, ${t.temperature}°` : mode;
    }
    case "media_player":
      if (t.state === "off") return "Off";
      return t.volume_level != null ? `${cap(t.state)}, ${pct(t.volume_level)}` : cap(t.state);
    case "water_heater":
      return t.temperature != null ? `${cap(t.state)}, ${t.temperature}°` : cap(t.state);
    case "switch":
    case "input_boolean":
    case "siren":
    case "remote":
      return t.state === "on" ? "On" : "Off";
    default:
      return String(t.state);
  }
}

/** Whether a tile should render as "on" (bright), like Apple Home. */
function isActive(eid, t) {
  const domain = eid.split(".")[0];
  if (["select", "input_select", "number", "input_number"].includes(domain)) return true;
  return !["off", "closed", "locked", "idle", "paused", "standby", "unavailable", "unknown"].includes(
    String(t.state)
  );
}

/**
 * When a dimmable light is turned on in the editor, give it a brightness so
 * the scene sets one (and the tile can show it). Uses the light's current
 * level if it's on, otherwise 100%, which is what the slider shows.
 */
function seedLightBrightness(eid, t, live) {
  if (!eid.startsWith("light.") || t.state !== "on" || t.brightness != null || !live) return;
  const modes = live.attributes.supported_color_modes || [];
  if (!modes.some((m) => m !== "onoff")) return;
  t.brightness = live.state === "on" && live.attributes.brightness != null ? live.attributes.brightness : 255;
}

/** Accent color for an active tile's icon. */
function tileColor(eid, t) {
  const domain = eid.split(".")[0];
  if (domain === "climate") {
    if (t.state === "heat") return HEAT_COLOR;
    if (t.state === "cool") return COOL_COLOR;
    return "#34c759";
  }
  return (
    {
      light: "#ffb300",
      fan: "#34c759",
      cover: "#5e5ce6",
      media_player: "#ff375f",
      lock: "#30b0c7",
      humidifier: "#64d2ff",
      water_heater: "#ff9500",
    }[domain] || "var(--primary-color, #03a9f4)"
  );
}

/**
 * Drop the room name from an accessory name when it's shown under that room,
 * the way Apple Home does: "Master Bedroom Fan" under Master Bedroom -> "Fan".
 */
function shortName(name, areaName) {
  if (!areaName) return name;
  const prefix = areaName.toLowerCase() + " ";
  if (name.toLowerCase().startsWith(prefix) && name.length > prefix.length) {
    const rest = name.slice(prefix.length);
    return rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  return name;
}

const ICON_CHECK =
  '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2Z"/></svg>';
const ICON_BACK =
  '<svg viewBox="0 0 24 24" width="22" height="22"><path fill="currentColor" d="M15.4 7.4 14 6l-6 6 6 6 1.4-1.4L10.8 12l4.6-4.6Z"/></svg>';
const ICON_MENU =
  '<svg viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M3 6h18v2H3V6m0 5h18v2H3v-2m0 5h18v2H3v-2Z"/></svg>';
const ICON_PLUS =
  '<svg viewBox="0 0 24 24" width="26" height="26"><path fill="currentColor" d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2Z"/></svg>';
const ICON_CLOSE =
  '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12 19 6.4Z"/></svg>';

const VIEW_SCENES = "scenes";
const VIEW_EDIT = "customize";
const VIEW_PICK = "accessories";

// ---- component -------------------------------------------------------------

class SceneBuilderPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._loaded = false;
    this._areas = [];
    this._entitiesByArea = new Map(); // areaId -> [{entity_id, name}]
    this._entityArea = new Map(); // entity_id -> areaId
    this._entityName = new Map(); // entity_id -> registry/friendly name
    this._areaName = new Map();
    this._targets = new Map(); // entity_id -> target state {state, ...attrs}
    this._scenes = []; // [{id, name, count}] of editable scenes
    this._yamlOnlyScenes = 0; // scene.* entities with no config id
    this._sceneSig = ""; // detects scene changes made elsewhere
    // HA takes a moment to reload scenes after a save or delete. Until its
    // states catch up, these keep the scene list showing what we just did.
    this._pendingScenes = new Map(); // id -> {id, name, count}
    this._deletedIds = new Set();
    this._currentSceneId = null; // set when editing an existing scene
    this._sceneName = "";
    this._dirty = false; // unsaved changes in the Customize view
    this._status = null; // {type, text}
    this._view = VIEW_SCENES;
    this._pick = null; // Set of entity_ids while the Accessories view is open
    this._orphans = new Set(); // registry entities no integration provides any more
    this._query = ""; // Accessories view filter
    this._sheetEid = null; // entity whose control sheet is open
    this._lastClimateMode = new Map(); // for the climate tile's quick toggle
    // entity_id -> state captured just before that entity was first previewed.
    // Null when nothing is previewed. Kept across scenes, since it describes
    // the devices, not the scene; cleared by Revert.
    this._previewSnapshot = null;

    this.shadowRoot.innerHTML = `<style>${STYLES}</style><div id="app"></div><div id="sheet"></div>`;
    const root = this.shadowRoot;
    root.addEventListener("click", (e) => this._onClick(e));
    root.addEventListener("input", (e) => this._onInput(e));
    root.addEventListener("change", (e) => this._onInput(e));
    root.addEventListener("dial-change", (e) => this._onDial(e));
    root.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this._sheetEid) this._closeSheet();
    });
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    this.toggleAttribute("dark", !!(hass.themes && hass.themes.darkMode));
    if (first && !this._loaded) {
      this._loadRegistries();
      return;
    }
    // Keep the scene list current when scenes change elsewhere (or after a
    // save, once HA reports the new scene). Only re-render if it changed.
    if (this._loaded && this._view === VIEW_SCENES) {
      const before = this._sceneSig;
      this._refreshSceneList();
      if (this._sceneSig !== before) this._render();
    }
  }
  get hass() {
    return this._hass;
  }

  // HA sets `narrow` on panels when the sidebar is collapsed (phones, small
  // windows). It shows the menu button, the only way to open the sidebar.
  set narrow(v) {
    this.toggleAttribute("narrow", !!v);
  }

  async _loadRegistries() {
    this._loaded = true;
    try {
      const [areas, devices, entities] = await Promise.all([
        this._hass.callWS({ type: "config/area_registry/list" }),
        this._hass.callWS({ type: "config/device_registry/list" }),
        this._hass.callWS({ type: "config/entity_registry/list" }),
      ]);

      const deviceArea = new Map(devices.map((d) => [d.id, d.area_id || null]));
      this._areaName = new Map(areas.map((a) => [a.area_id, a.name]));
      this._areaName.set(UNASSIGNED, "Unassigned");
      const regById = new Map(entities.map((e) => [e.entity_id, e]));

      // Union the entity registry with the live-state entity ids. YAML-defined
      // helpers (input_select/input_boolean/input_number declared in
      // configuration.yaml) usually have no unique_id, so they never appear in
      // the registry - they exist only in states.
      const ids = new Set();
      for (const e of entities)
        if (SCENE_DOMAINS.has(e.entity_id.split(".")[0])) ids.add(e.entity_id);
      for (const id in this._hass.states)
        if (SCENE_DOMAINS.has(id.split(".")[0])) ids.add(id);

      // Hardware that another entity drives, such as a mini-split or baseboard
      // relay run by a Mini-split Thermostat (it names them in unit_entity and
      // secondary_heaters). A scene should set the thermostat, not the parts.
      const controlled = new Set();
      for (const id in this._hass.states) {
        const a = this._hass.states[id].attributes || {};
        if (typeof a.unit_entity === "string") controlled.add(a.unit_entity);
        if (Array.isArray(a.secondary_heaters))
          for (const x of a.secondary_heaters) if (typeof x === "string") controlled.add(x);
      }

      const byArea = new Map();
      this._orphans = new Set();
      for (const eid of ids) {
        const e = regById.get(eid);
        const st = this._hass.states[eid];
        const areaId = (e && (e.area_id || deviceArea.get(e.device_id))) || UNASSIGNED;
        // Prefer HA's own friendly name: it already combines the device name with
        // the entity name. An entity whose registry name is blank ("") takes its
        // device's name there, whereas original_name is the integration's default
        // (e.g. "MSS560-87f1 Dimmer Switch"). The registry names are the fallback
        // for entities that have no state yet.
        const name =
          (st && st.attributes.friendly_name) || (e && (e.name || e.original_name)) || eid;
        // Remember area and name for every entity, so scene members that are
        // hidden from the picker still show up properly in Customize.
        this._entityArea.set(eid, areaId);
        this._entityName.set(eid, name);
        // In the registry but not provided by its integration any more: no state
        // at all, or only the "restored" placeholder HA writes at startup. These
        // are the entities HA's own entity page lets you remove.
        if (e && (!st || st.attributes.restored)) this._orphans.add(eid);
        else this._orphans.delete(eid);
        // Disabled (no usable state) and hidden (visible=false) entities stay
        // out of the picker. YAML helpers can't be hidden, so they always pass.
        if (e && (e.disabled_by || e.hidden_by)) continue;
        // Settings and diagnostics (e.g. a relay's power-on behavior) aren't
        // things a scene sets, and neither are parts a thermostat drives.
        if (e && e.entity_category) continue;
        if (controlled.has(eid)) continue;
        if (!byArea.has(areaId)) byArea.set(areaId, []);
        byArea.get(areaId).push({ entity_id: eid, name });
      }
      for (const list of byArea.values()) list.sort((x, y) => x.name.localeCompare(y.name));

      this._areas = [...byArea.keys()].sort((x, y) => this._areaSort(x, y));
      this._entitiesByArea = byArea;
      this._refreshSceneList();
      this._render();
    } catch (err) {
      this._status = { type: "error", text: `Failed to load: ${err.message || err}` };
      this._render();
    }
  }

  /** Sort area ids by label, with Unassigned pinned last. */
  _areaSort(x, y) {
    if (x === UNASSIGNED) return 1;
    if (y === UNASSIGNED) return -1;
    return (this._areaName.get(x) || x).localeCompare(this._areaName.get(y) || y);
  }

  /** Build the editable-scene list from the scene.* entities in state. */
  _refreshSceneList() {
    const scenes = [];
    let yamlOnly = 0;
    for (const id in this._hass.states) {
      if (!id.startsWith("scene.")) continue;
      const s = this._hass.states[id];
      // Only scenes created through the config store have an id and can be
      // edited via the REST endpoint.
      if (s.attributes && s.attributes.id != null) {
        scenes.push({
          id: String(s.attributes.id),
          name: s.attributes.friendly_name || id,
          count: (s.attributes.entity_id || []).length,
        });
      } else {
        yamlOnly++;
      }
    }
    for (const [id, pending] of this._pendingScenes) {
      const known = scenes.find((s) => s.id === id);
      // HA has caught up once the scene shows the saved name.
      if (known && known.name === pending.name) this._pendingScenes.delete(id);
      else if (known) Object.assign(known, pending);
      else scenes.push(pending);
    }
    for (const id of this._deletedIds) {
      if (!scenes.some((s) => s.id === id)) this._deletedIds.delete(id);
    }
    this._scenes = scenes.filter((s) => !this._deletedIds.has(s.id));
    this._scenes.sort((a, b) => a.name.localeCompare(b.name));
    this._yamlOnlyScenes = yamlOnly;
    this._sceneSig = JSON.stringify(scenes);
  }

  _nameFor(eid) {
    const st = this._hass.states[eid];
    return this._entityName.get(eid) || (st && st.attributes.friendly_name) || eid;
  }

  // ---- navigation -----------------------------------------------------------

  async _openScene(sceneId) {
    try {
      const cfg = await this._hass.callApi("GET", `config/scene/config/${sceneId}`);
      this._currentSceneId = sceneId;
      this._sceneName = cfg.name || "";
      this._targets = new Map();
      for (const [eid, val] of Object.entries(cfg.entities || {})) {
        // scenes.yaml allows a bare state string as shorthand.
        const t = typeof val === "string" ? { state: val } : { ...val };
        // Older scenes may pair Away with a mode and setpoints; show them the
        // way they'll be saved from now on.
        if (eid.startsWith("climate.") && isActivePreset(t.preset_mode))
          applyPresetMode(t, this._hass.states[eid]);
        this._targets.set(eid, t);
      }
      this._dirty = false;
      this._status = null;
      this._view = VIEW_EDIT;
      this._render(true);
    } catch (err) {
      this._status = { type: "error", text: `Couldn't open the scene: ${err.message || err}` };
      this._render();
    }
  }

  /** New scene: start by picking accessories, like Apple Home. */
  _newScene() {
    this._currentSceneId = null;
    this._sceneName = "";
    this._targets = new Map();
    this._dirty = false;
    this._status = null;
    this._enterPicker();
  }

  _leaveEditor() {
    if (this._dirty && !confirm("Discard your unsaved changes to this scene?")) return;
    this._currentSceneId = null;
    this._sceneName = "";
    this._targets = new Map();
    this._dirty = false;
    this._status = null;
    this._view = VIEW_SCENES;
    this._refreshSceneList();
    this._render(true);
  }

  _enterPicker() {
    this._pick = new Set(this._targets.keys());
    // Scene members the picker would normally leave out (hidden, config, or
    // driven by a thermostat) still show while they're in this scene, marked
    // "In scene, hidden", so you can see them and uncheck them.
    const shown = new Set();
    for (const list of this._entitiesByArea.values()) for (const e of list) shown.add(e.entity_id);
    this._pickExtras = new Map();
    for (const eid of this._targets.keys()) {
      if (shown.has(eid) || this._isMissing(eid)) continue;
      const areaId = this._entityArea.get(eid) || UNASSIGNED;
      if (!this._pickExtras.has(areaId)) this._pickExtras.set(areaId, []);
      this._pickExtras.get(areaId).push({ entity_id: eid, name: this._nameFor(eid), extra: true });
    }
    this._query = "";
    this._view = VIEW_PICK;
    this._render(true);
  }

  /**
   * Delete a room's orphaned entities from HA's entity registry, the same as
   * selecting them under Settings > Entities and choosing Remove. Only entities
   * no integration provides are offered, so they don't come straight back.
   */
  async _removeMissing(areaId) {
    const list = (this._entitiesByArea.get(areaId) || []).filter((e) =>
      this._orphans.has(e.entity_id)
    );
    if (!list.length) return;
    const room = this._areaName.get(areaId) || areaId;
    const names = list.map((e) => `  ${e.name} (${e.entity_id})`).join("\n");
    if (
      !window.confirm(
        `Remove ${list.length} missing accessor${list.length === 1 ? "y" : "ies"} from ${room}?\n\n` +
          `${names}\n\nThey'll be deleted from Home Assistant's entity registry. ` +
          `Scenes and automations that use them aren't changed.`
      )
    )
      return;
    const failed = [];
    for (const e of list) {
      try {
        await this._hass.callWS({ type: "config/entity_registry/remove", entity_id: e.entity_id });
        this._pick?.delete(e.entity_id);
        if (this._targets.delete(e.entity_id)) this._dirty = true;
      } catch (err) {
        failed.push(`${e.entity_id}: ${err.message || err}`);
      }
    }
    const done = list.length - failed.length;
    this._status = failed.length
      ? { type: "error", text: `Removed ${done}. Couldn't remove ${failed.join("; ")}` }
      : { type: "ok", text: `Removed ${done} missing accessor${done === 1 ? "y" : "ies"}.` };
    await this._loadRegistries();
  }

  /** No live state: deleted from HA, or its integration no longer provides it. */
  _isMissing(eid) {
    return !this._hass.states[eid] || this._orphans.has(eid);
  }

  /**
   * Customize: drop a room's missing accessories from this scene (saved with the
   * scene), and delete any that are still in the entity registry.
   */
  async _removeMissingFromScene(areaId) {
    const eids = [...this._targets.keys()].filter(
      (eid) => this._isMissing(eid) && (this._entityArea.get(eid) || UNASSIGNED) === areaId
    );
    if (!eids.length) return;
    const inRegistry = eids.filter((eid) => this._orphans.has(eid));
    const names = eids.map((eid) => `  ${this._nameFor(eid)}`).join("\n");
    const s = eids.length === 1 ? "y" : "ies";
    if (
      !window.confirm(
        `Remove ${eids.length} missing accessor${s} from this scene?\n\n${names}\n\n` +
          (inRegistry.length
            ? `${inRegistry.length} of them will also be deleted from Home Assistant's entity registry. `
            : "") +
          `Save the scene to keep the change.`
      )
    )
      return;
    for (const eid of eids) this._targets.delete(eid);
    this._dirty = true;
    const failed = [];
    for (const eid of inRegistry) {
      try {
        await this._hass.callWS({ type: "config/entity_registry/remove", entity_id: eid });
      } catch (err) {
        failed.push(`${eid}: ${err.message || err}`);
      }
    }
    this._status = failed.length
      ? { type: "error", text: `Removed from the scene, but couldn't delete ${failed.join("; ")}` }
      : { type: "ok", text: `Removed ${eids.length} missing accessor${s}. Save to keep it.` };
    if (inRegistry.length) await this._loadRegistries();
    else this._render();
  }

  /** A room's tiles in the picker: its accessories plus this scene's hidden members. */
  _pickList(areaId) {
    const base = this._entitiesByArea.get(areaId) || [];
    const extra = (this._pickExtras && this._pickExtras.get(areaId)) || [];
    return extra.length ? [...base, ...extra].sort((x, y) => x.name.localeCompare(y.name)) : base;
  }

  /** Done: add newly checked accessories, drop unchecked ones. */
  _applyPicker() {
    const pickable = new Set();
    for (const list of this._entitiesByArea.values())
      for (const e of list) pickable.add(e.entity_id);
    for (const list of (this._pickExtras || new Map()).values())
      for (const e of list) pickable.add(e.entity_id);
    for (const eid of this._pick) {
      if (!this._targets.has(eid)) {
        this._addEntity(eid);
        this._dirty = true;
      }
    }
    // Only drop accessories the picker showed; members that are hidden from
    // the picker can't be unchecked, so they stay.
    for (const eid of [...this._targets.keys()]) {
      if (pickable.has(eid) && !this._pick.has(eid)) {
        this._targets.delete(eid);
        this._dirty = true;
      }
    }
    this._pick = null;
    this._view = VIEW_EDIT;
    this._render(true);
  }

  _cancelPicker() {
    this._pick = null;
    // Cancelling the first pick of a brand-new, empty scene goes back home.
    if (!this._currentSceneId && this._targets.size === 0 && !this._sceneName) {
      this._view = VIEW_SCENES;
    } else {
      this._view = VIEW_EDIT;
    }
    this._render(true);
  }

  // ---- scene actions --------------------------------------------------------

  async _deleteScene() {
    if (!this._currentSceneId) return;
    if (!confirm(`Delete the scene "${this._sceneName}"? This can't be undone.`)) return;
    try {
      await this._hass.callApi("DELETE", `config/scene/config/${this._currentSceneId}`);
      const name = this._sceneName;
      this._pendingScenes.delete(this._currentSceneId);
      this._deletedIds.add(this._currentSceneId);
      this._dirty = false;
      this._leaveEditor();
      this._status = { type: "ok", text: `Deleted "${name}".` };
      this._render();
    } catch (err) {
      this._status = { type: "error", text: `Delete failed: ${err.message || err}` };
      this._render();
    }
  }

  async _save() {
    const name = this._sceneName.trim();
    if (!name) {
      this._status = { type: "error", text: "Give the scene a name first." };
      this._render();
      this.shadowRoot.getElementById("scene-name")?.focus();
      return;
    }
    if (this._targets.size === 0) {
      this._status = { type: "error", text: "Add at least one accessory." };
      this._render();
      return;
    }
    const id = this._currentSceneId || String(Date.now());
    const editing = !!this._currentSceneId;
    try {
      await this._hass.callApi("POST", `config/scene/config/${id}`, {
        name,
        entities: this._sceneEntities(),
      });
      this._currentSceneId = id;
      this._pendingScenes.set(id, { id, name, count: this._targets.size });
      this._dirty = false;
      this._status = { type: "ok", text: `${editing ? "Updated" : "Saved"} "${name}".` };
    } catch (err) {
      this._status = { type: "error", text: `Save failed: ${err.message || err}` };
    }
    this._render();
  }

  /** The scene's entities as they'll be written or applied. */
  _sceneEntities() {
    const entities = {};
    for (const [eid, t] of this._targets)
      entities[eid] = sanitizeTarget(eid, t, this._hass.states[eid]);
    return entities;
  }

  /**
   * Apply the scene to the devices without saving it. The first time each
   * entity is previewed, its current state is recorded so Revert can put it
   * back.
   */
  async _preview() {
    if (this._targets.size === 0) return;
    const snapshot = this._previewSnapshot || new Map();
    for (const eid of this._targets.keys()) {
      const st = this._hass.states[eid];
      if (st && !snapshot.has(eid)) snapshot.set(eid, captureState(st));
    }
    this._previewSnapshot = snapshot;
    try {
      await this._hass.callService("scene", "apply", { entities: this._sceneEntities() });
      this._status = {
        type: "ok",
        text: "Previewing. Your accessories are set to this scene, but nothing is saved.",
      };
    } catch (err) {
      this._status = { type: "error", text: `Preview failed: ${err.message || err}` };
    }
    this._render();
  }

  /** Put every previewed device back the way it was before its first preview. */
  async _revert() {
    if (!this._previewSnapshot) return;
    const entities = {};
    for (const [eid, t] of this._previewSnapshot)
      entities[eid] = sanitizeTarget(eid, t, this._hass.states[eid]);
    try {
      await this._hass.callService("scene", "apply", { entities });
      this._previewSnapshot = null;
      this._status = { type: "ok", text: "Put your accessories back the way they were." };
    } catch (err) {
      this._status = { type: "error", text: `Revert failed: ${err.message || err}` };
    }
    this._render();
  }

  /** Turn the scene being edited into a new, unsaved copy. */
  _duplicate() {
    if (!this._currentSceneId) return;
    const source = this._sceneName;
    this._currentSceneId = null;
    this._sceneName = `${source} (copy)`;
    this._targets = new Map([...this._targets].map(([eid, t]) => [eid, structuredClone(t)]));
    this._dirty = true;
    this._status = { type: "ok", text: `Copied "${source}". Rename it if you like, then save.` };
    this._render(true);
  }

  _addEntity(eid) {
    if (this._targets.has(eid)) return;
    const st = this._hass.states[eid];
    this._targets.set(eid, st ? captureState(st) : { state: "on" });
  }

  /**
   * Tile icon tap: flip the accessory's main on/off-style setting. Returns
   * false when the accessory has no single toggle, so the caller opens its
   * control sheet instead.
   */
  _quickToggle(eid) {
    const t = this._targets.get(eid);
    if (!t) return false;
    const domain = eid.split(".")[0];
    if (domain === "lock") {
      t.state = t.state === "locked" ? "unlocked" : "locked";
    } else if (SWITCH_DOMAINS.has(domain)) {
      t.state = t.state === "on" ? "off" : "on";
      seedLightBrightness(eid, t, this._hass.states[eid]);
    } else if (domain === "cover") {
      const open = t.current_position != null ? t.current_position > 0 : t.state === "open";
      t.current_position = open ? 0 : 100;
      t.state = open ? "closed" : "open";
    } else if (domain === "media_player") {
      t.state = t.state === "off" ? "on" : "off";
    } else if (domain === "climate") {
      if (t.state !== "off") {
        this._lastClimateMode.set(eid, t.state);
        t.state = "off";
        delete t.preset_mode;
      } else {
        const live = this._hass.states[eid];
        const modes = (live && live.attributes.hvac_modes) || [];
        const back =
          this._lastClimateMode.get(eid) || modes.find((m) => m !== "off");
        if (!back) return false;
        t.state = back;
      }
    } else {
      return false;
    }
    this._dirty = true;
    return true;
  }

  // ---- rendering --------------------------------------------------------------

  /** Render the current view. `toTop` scrolls back up after switching views. */
  _render(toTop = false) {
    const app = this.shadowRoot.getElementById("app");
    if (this._view === VIEW_PICK) app.innerHTML = this._renderPicker();
    else if (this._view === VIEW_EDIT) app.innerHTML = this._renderEditor();
    else app.innerHTML = this._renderScenes();
    if (this._view === VIEW_PICK && this._query) this._applyFilter();
    if (toTop) this.scrollTop = 0;
    this._renderSheet();
  }

  _statusHtml() {
    return this._status
      ? `<div class="status ${this._status.type}">${escapeHtml(this._status.text)}</div>`
      : "";
  }

  _renderScenes() {
    const tiles = this._scenes
      .map(
        (s) => `
        <button class="scene-tile" data-action="open-scene" data-scene="${escapeAttr(s.id)}">
          <span class="scene-icon"><ha-icon icon="mdi:palette-swatch"></ha-icon></span>
          <span class="tile-text">
            <span class="tile-name">${escapeHtml(s.name)}</span>
            <span class="tile-state">${s.count} ${s.count === 1 ? "accessory" : "accessories"}</span>
          </span>
        </button>`
      )
      .join("");
    const note = this._yamlOnlyScenes
      ? `<p class="note">${this._yamlOnlyScenes} ${
          this._yamlOnlyScenes === 1 ? "scene was" : "scenes were"
        } written in YAML without an <code>id</code>, so ${
          this._yamlOnlyScenes === 1 ? "it isn't" : "they aren't"
        } listed here.</p>`
      : "";
    return `
      <div class="topbar">
        <button class="icon-btn menu" data-action="menu" aria-label="Open sidebar">${ICON_MENU}</button>
        <div class="topbar-title">Scene Builder</div>
      </div>
      <main class="content">
        <h1 class="page-title">Scenes</h1>
        ${this._statusHtml()}
        <div class="scene-grid">
          <button class="scene-tile new" data-action="new-scene">
            <span class="scene-icon">${ICON_PLUS}</span>
            <span class="tile-text"><span class="tile-name">New scene</span>
            <span class="tile-state">Pick accessories by room</span></span>
          </button>
          ${tiles}
        </div>
        ${note}
      </main>`;
  }

  /** Group entity ids by area, in area sort order. */
  _groupByArea(eids) {
    const groups = new Map();
    for (const eid of eids) {
      const areaId = this._entityArea.get(eid) || UNASSIGNED;
      if (!groups.has(areaId)) groups.set(areaId, []);
      groups.get(areaId).push(eid);
    }
    for (const list of groups.values())
      list.sort((a, b) => this._nameFor(a).localeCompare(this._nameFor(b)));
    return [...groups.keys()].sort((x, y) => this._areaSort(x, y)).map((a) => [a, groups.get(a)]);
  }

  _renderEditor() {
    const editing = !!this._currentSceneId;
    const groups = this._groupByArea([...this._targets.keys()]);
    const sections = groups
      .map(
        ([areaId, eids]) => {
          const missing = eids.filter((eid) => this._isMissing(eid)).length;
          return `
        <section class="room">
          <div class="room-head">
            <h2>${escapeHtml(this._areaName.get(areaId) || areaId)}</h2>
            ${
              missing
                ? `<button class="text-btn danger" data-action="scene-remove-missing" data-area="${escapeAttr(
                    areaId
                  )}">Remove ${missing} missing</button>`
                : ""
            }
          </div>
          <div class="tile-grid">${eids.map((eid) => this._renderEditTile(eid)).join("")}</div>
        </section>`;
        }
      )
      .join("");
    const body = this._targets.size
      ? `${sections}
         <button class="wide-btn" data-action="pick">Add or remove accessories</button>`
      : `<div class="empty">
           <p>This scene doesn't have any accessories yet.</p>
           <button class="wide-btn" data-action="pick">Add accessories</button>
         </div>`;
    const extra = editing
      ? `<div class="danger-zone">
           <button class="text-btn" data-action="duplicate">Duplicate scene</button>
           <button class="text-btn danger" data-action="delete">Delete scene</button>
         </div>`
      : "";
    return `
      <div class="topbar">
        <button class="nav-btn" data-action="back">${ICON_BACK}<span>Scenes</span></button>
        <div class="topbar-title">${editing ? "Edit scene" : "New scene"}</div>
        <span class="topbar-spacer"></span>
      </div>
      <main class="content">
        <input id="scene-name" class="name-input" type="text" placeholder="Scene name"
          value="${escapeAttr(this._sceneName)}" autocomplete="off" />
        <p class="hint">Tap an icon to turn it on or off. Tap a tile for more settings.</p>
        ${body}
        ${extra}
      </main>
      <div class="bottombar">
        ${this._statusHtml()}
        <div class="bar-row">
          <button class="btn secondary" data-action="preview" ${
            this._targets.size ? "" : "disabled"
          }>Preview</button>
          ${this._previewSnapshot ? `<button class="btn secondary" data-action="revert">Revert</button>` : ""}
          <button class="btn primary" data-action="save" ${this._targets.size ? "" : "disabled"}>${
      editing ? "Save changes" : "Save scene"
    }</button>
        </div>
      </div>`;
  }

  _renderEditTile(eid) {
    const t = this._targets.get(eid);
    const st = this._hass.states[eid];
    const areaName = this._areaName.get(this._entityArea.get(eid));
    const name = shortName(this._nameFor(eid), areaName);
    const on = isActive(eid, t);
    const summary = st ? stateSummary(eid, t) : "Unavailable";
    return `
      <div class="tile ${on ? "on" : ""} ${st ? "" : "missing"}" data-action="tile-open"
        data-eid="${escapeAttr(eid)}" role="button" tabindex="0" style="--tile-color:${tileColor(eid, t)}">
        <button class="tile-icon" data-action="tile-toggle" data-eid="${escapeAttr(eid)}"
          aria-label="Turn ${escapeAttr(name)} on or off">
          ${iconHtml(eid, st, t)}
        </button>
        <span class="tile-text">
          <span class="tile-name">${escapeHtml(name)}</span>
          <span class="tile-state">${escapeHtml(summary)}</span>
        </span>
      </div>`;
  }

  _updateTile(eid) {
    const tile = this.shadowRoot.querySelector(`#app .tile[data-eid="${cssEscape(eid)}"]`);
    if (tile && this._targets.has(eid)) tile.outerHTML = this._renderEditTile(eid);
  }

  _renderPicker() {
    const areas = [...new Set([...this._areas, ...(this._pickExtras || new Map()).keys()])].sort(
      (x, y) => this._areaSort(x, y)
    );
    const sections = areas
      .map((areaId) => {
        const list = this._pickList(areaId);
        if (!list.length) return "";
        const areaName = this._areaName.get(areaId) || areaId;
        const all = list.every((e) => this._pick.has(e.entity_id));
        const missing = list.filter((e) => this._orphans.has(e.entity_id)).length;
        return `
          <section class="room" data-area="${escapeAttr(areaId)}">
            <div class="room-head">
              <h2>${escapeHtml(areaName)}</h2>
              <span class="room-actions">
                ${
                  missing
                    ? `<button class="text-btn danger" data-action="remove-missing" data-area="${escapeAttr(
                        areaId
                      )}">Remove ${missing} missing</button>`
                    : ""
                }
                <button class="text-btn" data-action="pick-area" data-area="${escapeAttr(areaId)}">${
          all ? "Deselect all" : "Select all"
        }</button>
              </span>
            </div>
            <div class="tile-grid">
              ${list.map((e) => this._renderPickTile(e, areaName)).join("")}
            </div>
          </section>`;
      })
      .join("");
    return `
      <div class="topbar">
        <button class="nav-btn" data-action="pick-cancel"><span>Cancel</span></button>
        <div class="topbar-title">
          Accessories
          <span class="topbar-sub" id="pick-count">${this._pick.size} selected</span>
        </div>
        <button class="nav-btn strong" data-action="pick-done"><span>Done</span></button>
      </div>
      <main class="content">
        <input id="search" class="search" type="search" placeholder="Search accessories"
          value="${escapeAttr(this._query)}" autocomplete="off" />
        ${this._statusHtml()}
        ${sections}
        <p class="empty hidden" id="no-match">No accessories match your search.</p>
      </main>`;
  }

  _renderPickTile(e, areaName) {
    const eid = e.entity_id;
    const st = this._hass.states[eid];
    const live = st ? { state: st.state, ...st.attributes } : { state: "unavailable" };
    const selected = this._pick.has(eid);
    const name = shortName(e.name, areaName);
    return `
      <button class="tile pick ${isActive(eid, live) ? "on" : ""} ${selected ? "selected" : ""}"
        data-action="pick-toggle" data-eid="${escapeAttr(eid)}"
        data-search="${escapeAttr(`${e.name} ${eid} ${areaName}`.toLowerCase())}"
        aria-pressed="${selected}" style="--tile-color:${tileColor(eid, live)}">
        <span class="tile-icon">${iconHtml(eid, st, live)}</span>
        <span class="check">${ICON_CHECK}</span>
        <span class="tile-text">
          <span class="tile-name">${escapeHtml(name)}</span>
          <span class="tile-state">${escapeHtml(
            this._orphans.has(eid)
              ? "No longer provided"
              : e.extra
              ? `In scene, hidden · ${stateSummary(eid, live)}`
              : stateSummary(eid, live)
          )}</span>
        </span>
      </button>`;
  }

  /** Update picker counts and per-room button labels without re-rendering. */
  _refreshPickChrome() {
    const root = this.shadowRoot;
    root.getElementById("pick-count").textContent = `${this._pick.size} selected`;
    for (const btn of root.querySelectorAll('[data-action="pick-area"]')) {
      const list = this._pickList(btn.dataset.area);
      btn.textContent = list.every((e) => this._pick.has(e.entity_id))
        ? "Deselect all"
        : "Select all";
    }
    for (const tile of root.querySelectorAll(".tile.pick")) {
      const sel = this._pick.has(tile.dataset.eid);
      tile.classList.toggle("selected", sel);
      tile.setAttribute("aria-pressed", String(sel));
    }
  }

  _applyFilter() {
    const q = this._query.trim().toLowerCase();
    let any = false;
    for (const room of this.shadowRoot.querySelectorAll("section.room")) {
      let visible = 0;
      for (const tile of room.querySelectorAll(".tile.pick")) {
        const match = !q || tile.dataset.search.includes(q);
        tile.classList.toggle("hidden", !match);
        if (match) visible++;
      }
      room.classList.toggle("hidden", !visible);
      if (visible) any = true;
    }
    this.shadowRoot.getElementById("no-match")?.classList.toggle("hidden", any);
  }

  // ---- control sheet ------------------------------------------------------------

  _openSheet(eid) {
    this._sheetEid = eid;
    this._renderSheet();
    this.shadowRoot.querySelector(".sheet")?.focus();
  }

  _closeSheet() {
    const eid = this._sheetEid;
    this._sheetEid = null;
    this._renderSheet();
    if (eid) this._updateTile(eid);
  }

  _renderSheet() {
    const host = this.shadowRoot.getElementById("sheet");
    const eid = this._sheetEid;
    if (!eid || !this._targets.has(eid) || this._view !== VIEW_EDIT) {
      this._sheetEid = null;
      host.innerHTML = "";
      return;
    }
    const domain = eid.split(".")[0];
    const t = this._targets.get(eid);
    const st = this._hass.states[eid];
    const areaName = this._areaName.get(this._entityArea.get(eid)) || "";

    let headControl = "";
    if (domain === "lock") headControl = switchControl("state-lock", eid, t.state === "locked");
    else if (SWITCH_DOMAINS.has(domain)) headControl = switchControl("state-onoff", eid, t.state === "on");

    const body = this._renderCardBody(eid, domain, t, st);
    const isOff = SWITCH_DOMAINS.has(domain) && t.state !== "on";
    host.innerHTML = `
      <div class="backdrop" data-action="sheet-backdrop">
        <div class="sheet" role="dialog" aria-modal="true" aria-label="${escapeAttr(
          this._nameFor(eid)
        )}" tabindex="-1">
          <div class="sheet-head">
            <span class="sheet-icon" style="--tile-color:${tileColor(eid, t)}">${iconHtml(eid, st, t)}</span>
            <div class="sheet-title">
              <div class="sheet-name">${escapeHtml(this._nameFor(eid))}</div>
              <div class="sheet-sub">${escapeHtml(areaName)}${
      st ? "" : ' <span class="warn">Unavailable</span>'
    }</div>
            </div>
            ${headControl}
            <button class="icon-btn" data-action="sheet-close" aria-label="Close">${ICON_CLOSE}</button>
          </div>
          <div class="sheet-body ${isOff ? "is-off" : ""}">${
      body || `<p class="hint">On and off is the only setting for this accessory.</p>`
    }</div>
          <button class="btn primary sheet-done" data-action="sheet-close">Done</button>
          <button class="text-btn danger sheet-remove" data-action="sheet-remove" data-eid="${escapeAttr(
            eid
          )}">Remove from scene</button>
        </div>
      </div>`;
    const dial = host.querySelector("scene-builder-dial");
    if (dial) dial.config = this._dialConfig(t, (st && st.attributes) || {});
  }

  /** What the thermostat dial shows for a scene target. */
  _dialConfig(t, a) {
    const min = a.min_temp ?? 7;
    const max = a.max_temp ?? 35;
    const range = climateUsesRange(t, a);
    const fill = { heat: "start", cool: "end", auto: "start" }[t.state] || "none";
    return {
      min,
      max,
      step: a.target_temp_step || 0.5,
      unit: this._hass.config?.unit_system?.temperature || "°",
      current: a.current_temperature,
      range,
      ...(range ? { low: t.target_temp_low, high: t.target_temp_high } : { value: t.temperature }),
      color: tileColor("climate.", t),
      fill: range ? "start" : fill,
      inactive: t.state === "off" || (!range && fill === "none"),
    };
  }

  _onDial(e) {
    const t = this._targets.get(e.target.dataset.eid);
    if (!t) return;
    const { temperature, low, high } = e.detail;
    if (temperature != null) t.temperature = temperature;
    else {
      t.target_temp_low = low;
      t.target_temp_high = high;
    }
    this._dirty = true;
    this._updateTile(e.target.dataset.eid);
  }

  _setCardOff(eid, off) {
    this.shadowRoot.querySelector("#sheet .sheet-body")?.classList.toggle("is-off", off);
  }

  // ---- events ---------------------------------------------------------------------

  _onClick(e) {
    const seg = e.target.closest(".seg");
    if (seg) {
      this._onSegment(seg);
      this._dirty = true;
      this._updateTile(seg.dataset.eid);
      return;
    }
    const a = e.target.closest("[data-action]");
    if (!a || a.disabled) return;
    const { action, eid } = a.dataset;
    switch (action) {
      case "menu":
        // HA opens the sidebar when a panel fires hass-toggle-menu.
        this.dispatchEvent(new Event("hass-toggle-menu", { bubbles: true, composed: true }));
        break;
      case "open-scene":
        this._openScene(a.dataset.scene);
        break;
      case "new-scene":
        this._newScene();
        break;
      case "back":
        this._leaveEditor();
        break;
      case "pick":
        this._enterPicker();
        break;
      case "pick-toggle":
        if (this._pick.has(eid)) this._pick.delete(eid);
        else this._pick.add(eid);
        this._refreshPickChrome();
        break;
      case "pick-area": {
        const list = this._pickList(a.dataset.area);
        const all = list.every((x) => this._pick.has(x.entity_id));
        for (const x of list) {
          if (all) this._pick.delete(x.entity_id);
          else this._pick.add(x.entity_id);
        }
        this._refreshPickChrome();
        break;
      }
      case "remove-missing":
        this._removeMissing(a.dataset.area);
        break;
      case "scene-remove-missing":
        this._removeMissingFromScene(a.dataset.area);
        break;
      case "pick-done":
        this._applyPicker();
        break;
      case "pick-cancel":
        this._cancelPicker();
        break;
      case "tile-toggle":
        if (this._quickToggle(eid)) this._updateTile(eid);
        else this._openSheet(eid);
        break;
      case "tile-open":
        this._openSheet(eid);
        break;
      case "sheet-close":
        this._closeSheet();
        break;
      case "sheet-backdrop":
        // Only a click on the dimmed area itself, not inside the sheet.
        if (e.target === a) this._closeSheet();
        break;
      case "sheet-remove":
        this._targets.delete(eid);
        this._dirty = true;
        this._sheetEid = null;
        this._render();
        break;
      case "save":
        this._save();
        break;
      case "preview":
        this._preview();
        break;
      case "revert":
        this._revert();
        break;
      case "duplicate":
        this._duplicate();
        break;
      case "delete":
        this._deleteScene();
        break;
    }
  }

  _onInput(e) {
    const target = e.target;
    if (target.id === "search") {
      this._query = target.value;
      this._applyFilter();
      return;
    }
    if (target.id === "scene-name") {
      if (this._sceneName !== target.value) this._dirty = true;
      this._sceneName = target.value;
      return;
    }
    const el = target.closest("[data-ctrl]");
    if (!el || el.tagName === "BUTTON") return;
    this._onEditorInput(el);
    this._dirty = true;
    const edited = this._targets.get(el.dataset.eid);
    if (edited) seedLightBrightness(el.dataset.eid, edited, this._hass.states[el.dataset.eid]);
    this._updateTile(el.dataset.eid);
    // Sliders can turn an accessory on (e.g. brightness on a light that was
    // off), so keep the sheet's own switch in step.
    const t = this._targets.get(el.dataset.eid);
    const sw = this.shadowRoot.querySelector('#sheet [data-ctrl="state-onoff"]');
    if (t && sw && el !== sw) {
      sw.checked = t.state === "on";
      this._setCardOff(el.dataset.eid, t.state !== "on");
    }
  }

  _onSegment(btn) {
    const eid = btn.dataset.eid;
    const t = this._targets.get(eid);
    if (!t) return;
    if (btn.dataset.ctrl === "fan-preset") {
      // Tapping the active preset again clears it, so the scene leaves the
      // fan's preset alone.
      if (btn.classList.contains("active")) {
        delete t.preset_mode;
        btn.classList.remove("active");
        return;
      }
      t.preset_mode = btn.dataset.val;
      t.state = "on";
    } else {
      t.state = btn.dataset.val;
      // A climate mode change can swap the single setpoint for a low/high
      // range, and changes the tile color, so redraw the sheet.
      if (eid.startsWith("climate.")) return this._renderSheet();
    }
    // Highlight the active segment among its siblings.
    for (const sib of btn.parentElement.querySelectorAll(".seg"))
      sib.classList.toggle("active", sib === btn);
  }

  /**
   * Display label for a raw value, using HA's own translations where it has
   * them (so a custom integration's names, like "Fan keep", come through),
   * else a tidied-up version of the raw value.
   */
  _label(eid, attr, v) {
    const st = this._hass.states[eid];
    let out;
    try {
      if (st && attr === "state") out = this._hass.formatEntityState?.(st, v);
      else if (st) out = this._hass.formatEntityAttributeValue?.(st, attr, v);
    } catch (_) {
      out = undefined;
    }
    return out && out !== String(v) ? out : prettyValue(v);
  }

  /** Display name of an attribute (e.g. swing_mode -> "Fan keep" if translated). */
  _attrLabel(eid, attr, fallback) {
    const st = this._hass.states[eid];
    try {
      const out = st && this._hass.formatEntityAttributeName?.(st, attr);
      if (out && out !== attr) return out;
    } catch (_) {
      /* fall through */
    }
    return fallback;
  }

  _renderCardBody(eid, domain, t, live) {
    const a = (live && live.attributes) || {};
    switch (domain) {
      case "light": {
        const modes = a.supported_color_modes || [];
        const hasBright = modes.some((m) => m !== "onoff");
        const hasTemp = modes.includes("color_temp");
        const hasRgb = modes.some((m) => COLOR_MODES.includes(m));
        let html = "";
        if (hasBright)
          html += sliderRow("Brightness", "brightness", eid, t.brightness ?? 255, 0, 255, 1, (v) => `${Math.round((v / 255) * 100)}%`);
        if (hasTemp) {
          const min = a.min_color_temp_kelvin ?? 2000;
          const max = a.max_color_temp_kelvin ?? 6500;
          html += sliderRow("Color temp", "ctemp", eid, t.color_temp_kelvin ?? min, min, max, 50, (v) => `${v}K`);
        }
        if (hasRgb) html += colorRow("Color", "rgb", eid, t.rgb_color);
        return html;
      }
      case "fan": {
        let html = "";
        const presets = Array.isArray(a.preset_modes) ? a.preset_modes : [];
        if (presets.length)
          html += presets.length <= 4
            ? segmented("fan-preset", eid, t.preset_mode, presets)
            : selectRow("Preset", "fan-preset", eid, t.preset_mode, presets);
        // Only show a percentage slider if the fan actually supports speed.
        const hasPct =
          t.percentage != null || a.percentage != null || (a.supported_features & 1);
        if (hasPct)
          html += sliderRow("Speed", "fan-pct", eid, t.percentage ?? 100, 0, 100, 1, (v) => `${v}%`);
        return html;
      }
      case "humidifier": {
        const min = a.min_humidity ?? 0;
        const max = a.max_humidity ?? 100;
        return sliderRow("Target humidity", "humidity", eid, t.humidity ?? min, min, max, 1, (v) => `${v}%`);
      }
      case "cover":
        return sliderRow("Position", "cover-pos", eid, t.current_position ?? 0, 0, 100, 1, (v) => `${v}% open`);
      case "climate": {
        const modes = a.hvac_modes || ["off", "heat", "cool", "auto", "heat_cool"];
        const min = a.min_temp ?? 7;
        const max = a.max_temp ?? 35;
        let html = "";
        // Preset first: a preset like Away sets its own temperatures, so the
        // mode and setpoints below only say what the thermostat returns to
        // when the preset ends (the scene sets them first, then the preset).
        // "none" is how many devices report "no preset"; it isn't settable.
        const presets = (a.preset_modes || []).filter((p) => String(p).toLowerCase() !== "none");
        const fmtPreset = (v) => this._label(eid, "preset_mode", v);
        if (presets.length)
          html += selectRow(this._attrLabel(eid, "preset_mode", "Preset"), "climate-preset", eid, t.preset_mode, presets, true, fmtPreset);
        const presetOn = isActivePreset(t.preset_mode);
        if (presetOn)
          html += `<p class="hint preset-note">${escapeHtml(fmtPreset(t.preset_mode))} sets the mode and temperatures itself, so there's nothing else to pick.</p>`;
        else html += segmented("set-state", eid, t.state, modes, (v) => this._label(eid, "state", v));
        // Store whatever setpoints the sliders display, so the scene saves
        // what you see even if you never drag them (e.g. right after switching
        // into or out of heat_cool).
        if (presetOn) {
          // No setpoints: the preset owns them.
        } else if (climateUsesRange(t, a)) {
          t.target_temp_low ??= a.target_temp_low ?? clamp((t.temperature ?? min) - 2, min, max);
          t.target_temp_high ??= a.target_temp_high ?? clamp((t.temperature ?? max) + 2, min, max);
          html += dialSlot(eid);
        } else if ((a.supported_features || 0) & CLIMATE_TARGET_TEMP || t.temperature != null) {
          t.temperature ??=
            a.temperature ??
            (t.target_temp_low != null && t.target_temp_high != null
              ? Math.round((t.target_temp_low + t.target_temp_high) / 2)
              : min);
          html += dialSlot(eid);
        }
        if (a.fan_modes?.length)
          html += selectRow(this._attrLabel(eid, "fan_mode", "Fan mode"), "set-attr:fan_mode", eid, t.fan_mode, a.fan_modes, true, (v) => this._label(eid, "fan_mode", v));
        if (a.swing_modes?.length)
          html += selectRow(this._attrLabel(eid, "swing_mode", "Swing"), "set-attr:swing_mode", eid, t.swing_mode, a.swing_modes, true, (v) => this._label(eid, "swing_mode", v));
        return html;
      }
      case "media_player": {
        let html =
          segmented("set-state", eid, t.state, ["on", "off", "playing", "paused", "idle"]) +
          sliderRow("Volume", "mp-volume", eid, Math.round((t.volume_level ?? 0) * 100), 0, 100, 1, (v) => `${v}%`);
        if (a.source_list?.length) html += selectRow("Source", "set-attr:source", eid, t.source, a.source_list, true, String);
        return html;
      }
      case "water_heater": {
        const opts = a.operation_list || [t.state];
        const min = a.min_temp ?? 30;
        const max = a.max_temp ?? 80;
        const step = a.target_temp_step ?? 1;
        return (
          selectRow("Mode", "set-state", eid, t.state, opts, false, (v) => this._label(eid, "state", v)) +
          sliderRow("Temperature", "temperature", eid, t.temperature ?? min, min, max, step, (v) => `${v}°`)
        );
      }
      case "number":
      case "input_number": {
        const min = a.min ?? 0;
        const max = a.max ?? 100;
        const step = a.step ?? 1;
        return sliderRow("Value", "number-value", eid, num(t.state, min), min, max, step, (v) => `${v}`);
      }
      case "select":
      case "input_select":
        // Options are your own text (input_select) or the device's: show as-is
        // unless HA has a translation for them.
        return selectRow("Option", "set-state", eid, t.state, a.options || [t.state], false, (v) => {
          const out = this._label(eid, "state", v);
          return out === prettyValue(v) ? String(v) : out;
        });
      case "switch":
      case "input_boolean":
      case "siren":
      case "remote":
      case "lock":
        return ""; // switch in the head is the whole control
      default:
        return `<label class="ctl"><span>State</span><input type="text" data-ctrl="set-state" data-eid="${escapeAttr(
          eid
        )}" value="${escapeAttr(t.state)}" /></label>`;
    }
  }

  _onEditorInput(el) {
    const eid = el.dataset.eid;
    const t = this._targets.get(eid);
    if (!t) return;
    const ctrl = el.dataset.ctrl;

    // Dropdowns that set a single attribute ("set-attr:<name>"). An empty
    // value is "Don't set" and removes the attribute from the scene.
    if (ctrl === "climate-preset") {
      if (el.value === "") delete t.preset_mode;
      else t.preset_mode = el.value;
      if (isActivePreset(t.preset_mode)) applyPresetMode(t, this._hass.states[eid]);
      this._updateTile(eid);
      return this._renderSheet();
    }
    if (ctrl.startsWith("set-attr:")) {
      const key = ctrl.slice("set-attr:".length);
      if (el.value === "") delete t[key];
      else t[key] = el.value;
      return;
    }

    switch (ctrl) {
      case "state-onoff":
        t.state = el.checked ? "on" : "off";
        this._setCardOff(eid, !el.checked);
        break;
      case "state-lock":
        t.state = el.checked ? "locked" : "unlocked";
        break;
      case "brightness":
        t.state = "on";
        t.brightness = parseInt(el.value, 10);
        break;
      case "ctemp":
        t.state = "on";
        t.color_temp_kelvin = parseInt(el.value, 10);
        t.color_mode = "color_temp";
        break;
      case "rgb":
        t.state = "on";
        t.rgb_color = hexToRgb(el.value);
        t.color_mode = "rgb";
        break;
      case "fan-pct":
        t.percentage = parseInt(el.value, 10);
        break;
      case "fan-preset":
        t.preset_mode = el.value;
        t.state = "on";
        break;
      case "humidity":
        t.humidity = parseInt(el.value, 10);
        break;
      case "cover-pos":
        t.current_position = parseInt(el.value, 10);
        break;
      case "temperature":
        t.temperature = parseFloat(el.value);
        break;
      case "mp-volume":
        t.volume_level = parseInt(el.value, 10) / 100;
        break;
      case "number-value":
        t.state = parseFloat(el.value);
        break;
      case "set-state":
        t.state = el.value;
        break;
    }

    // Update the slider's own value label without a re-render (CSP-safe).
    const valEl = el.parentElement?.querySelector(".val");
    if (valEl) valEl.textContent = formatCtrlValue(ctrl, el.value);
  }
}

// ---- control builders ----------------------------------------------------

function switchControl(ctrl, eid, checked) {
  return `
    <label class="switch">
      <input type="checkbox" data-ctrl="${ctrl}" data-eid="${escapeAttr(eid)}" ${
    checked ? "checked" : ""
  } />
      <span class="track"></span>
      <span class="knob"></span>
    </label>`;
}

function segmented(ctrl, eid, value, options, fmt = prettyValue) {
  return `
    <div class="segmented">
      ${options
        .map(
          (o) =>
            `<button class="seg${String(o) === String(value) ? " active" : ""}" data-ctrl="${ctrl}" data-eid="${escapeAttr(
              eid
            )}" data-val="${escapeAttr(o)}">${escapeHtml(fmt(o))}</button>`
        )
        .join("")}
    </div>`;
}

/** Placeholder for the thermostat dial; _renderSheet gives it its values. */
function dialSlot(eid) {
  return `<scene-builder-dial data-eid="${escapeAttr(eid)}"></scene-builder-dial>`;
}

function sliderRow(label, ctrl, eid, value, min, max, step, fmt) {
  const v = clamp(Number(value), min, max);
  return `
    <label class="ctl">
      <span>${label} <em class="val">${escapeHtml(fmt ? fmt(v) : String(v))}</em></span>
      <input type="range" data-ctrl="${ctrl}" data-eid="${escapeAttr(eid)}"
        min="${min}" max="${max}" step="${step}" value="${v}" />
    </label>`;
}

// allowUnset adds a "Don't set" option (value ""), so the scene can leave that
// attribute alone.
function selectRow(label, ctrl, eid, value, options, allowUnset = false, fmt = prettyValue) {
  const unset = value == null || value === "";
  return `
    <label class="ctl">
      <span>${label}</span>
      <select data-ctrl="${ctrl}" data-eid="${escapeAttr(eid)}">
        ${allowUnset ? `<option value="" ${unset ? "selected" : ""}>Don't set</option>` : ""}
        ${options
          .map(
            (o) =>
              `<option value="${escapeAttr(o)}" ${
                String(o) === String(value) ? "selected" : ""
              }>${escapeHtml(fmt(o))}</option>`
          )
          .join("")}
      </select>
    </label>`;
}

function colorRow(label, ctrl, eid, rgb) {
  const hex = Array.isArray(rgb) ? rgbToHex(rgb) : "#ffffff";
  return `
    <label class="ctl toggle">
      <span>${label}</span>
      <input type="color" data-ctrl="${ctrl}" data-eid="${escapeAttr(eid)}" value="${hex}" />
    </label>`;
}

// Format a slider's displayed value by control type. Evaluated in the (CSP-safe)
// input handler; kept in sync with the fmt callbacks passed to sliderRow.
function formatCtrlValue(ctrl, raw) {
  const v = Number(raw);
  switch (ctrl) {
    case "brightness":
      return `${Math.round((v / 255) * 100)}%`;
    case "ctemp":
      return `${v}K`;
    case "fan-pct":
    case "humidity":
    case "mp-volume":
      return `${v}%`;
    case "cover-pos":
      return `${v}% open`;
    case "temperature":
      return `${v}°`;
    default:
      return `${v}`;
  }
}

// ---- thermostat dial -----------------------------------------------------

const DIAL_R = 145;
const DIAL_SWEEP = 270; // degrees, opening at the bottom
const DIAL_START = 135;

/**
 * A rotary temperature dial that looks and works like Home Assistant's own:
 * one handle for a single target, two for a low/high range, and +/- buttons.
 * HA's element can't be used here: it sets the live thermostat as it turns,
 * and its parts are only loaded once a dashboard has been opened.
 *
 * Set `config` once; fires "dial-change" with {temperature} or {low, high}.
 */
class SceneBuilderDial extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._drag = null;
    this._selected = "low";
  }

  set config(c) {
    this._c = c;
    this._v = c.range ? { low: c.low, high: c.high } : { value: c.value };
    if (!c.range) this._selected = "value";
    else if (this._selected === "value") this._selected = "low";
    this._build();
    this._paint();
  }

  _build() {
    const c = this._c;
    const ids = Object.keys(this._v);
    const names = { value: "Temperature", low: "Low", high: "High" };
    const track = this._arc(c.min, c.max);
    this.shadowRoot.innerHTML = `
      <style>${DIAL_STYLES}</style>
      <div class="dial ${c.inactive ? "inactive" : ""}" style="--value:${escapeAttr(c.color || "")}">
        <svg viewBox="0 0 320 320">
          <path class="bg" d="${track}"></path>
          <path class="current" d=""></path>
          ${ids.map((id) => `<path class="arc soft ${id}"></path><path class="arc active ${id}"></path>`).join("")}
          <path class="current over" d=""></path>
          <path class="hit" d="${track}"></path>
          ${ids
            .map(
              (id) => `<g class="handle ${id}" data-id="${id}" role="slider" tabindex="0" aria-label="${names[id]}"
                aria-valuemin="${c.min}" aria-valuemax="${c.max}"><circle class="grab" r="24"></circle><circle class="knob" r="12"></circle></g>`
            )
            .join("")}
        </svg>
        <div class="info">
          <div class="targets">${ids
            .map(
              (id) =>
                `<button class="target ${id}" data-id="${id}" aria-label="${names[id]}"><span class="num"></span><sup>${escapeHtml(c.unit)}</sup></button>`
            )
            .join("")}</div>
          ${c.current == null ? "" : `<div class="now">Now ${escapeHtml(this._fmt(c.current))}${escapeHtml(c.unit)}</div>`}
        </div>
        <div class="buttons">
          <button class="step" data-step="-1" aria-label="Lower"><svg viewBox="0 0 24 24"><path d="M19 13H5v-2h14v2Z"/></svg></button>
          <button class="step" data-step="1" aria-label="Raise"><svg viewBox="0 0 24 24"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2Z"/></svg></button>
        </div>
      </div>`;
    const $ = (s) => this.shadowRoot.querySelectorAll(s);
    for (const b of $(".step")) b.onclick = () => this._nudge(this._selected, Number(b.dataset.step));
    for (const b of $(".target"))
      b.onclick = () => {
        this._selected = b.dataset.id;
        this._paint();
      };
    for (const h of $(".handle"))
      h.onkeydown = (e) => {
        const dir = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
        if (!dir) return;
        e.preventDefault();
        this._selected = h.dataset.id;
        this._nudge(h.dataset.id, dir);
      };
    for (const el of $(".hit, .handle")) {
      el.onpointerdown = (e) => {
        if (e.button) return;
        e.preventDefault();
        el.setPointerCapture(e.pointerId);
        // Grabbing a handle moves that one. If both sit on the same value,
        // wait for the first move to see which way it's going.
        const raw = this._valueAt(e);
        const tied = this._c.range && this._v.low === this._v.high;
        this._drag = tied && el.dataset.id ? "tied" : el.dataset.id || this._nearest(raw);
        if (!el.dataset.id) this._move(raw);
        else if (!tied) {
          this._selected = this._drag;
          this._paint();
        }
      };
      el.onpointermove = (e) => this._drag && this._move(this._valueAt(e));
      el.onpointerup = el.onpointercancel = () => (this._drag = null);
    }
  }

  _fmt(v) {
    return String(Math.round(v * 10) / 10);
  }

  _angle(v) {
    const { min, max } = this._c;
    return DIAL_START + ((clamp(v, min, max) - min) / (max - min || 1)) * DIAL_SWEEP;
  }

  _point(v) {
    const a = (this._angle(v) * Math.PI) / 180;
    return [160 + DIAL_R * Math.cos(a), 160 + DIAL_R * Math.sin(a)];
  }

  _arc(from, to) {
    const [x1, y1] = this._point(from);
    const [x2, y2] = this._point(to);
    const large = this._angle(to) - this._angle(from) > 180 ? 1 : 0;
    return `M${x1} ${y1}A${DIAL_R} ${DIAL_R} 0 ${large} 1 ${x2} ${y2}`;
  }

  /** Value under the pointer; the gap at the bottom counts as the nearer end. */
  _valueAt(e) {
    const r = this.shadowRoot.querySelector("svg").getBoundingClientRect();
    const deg =
      (Math.atan2(e.clientY - r.top - r.height / 2, e.clientX - r.left - r.width / 2) * 180) / Math.PI;
    const gap = (360 - DIAL_SWEEP) / 2;
    const a = ((deg + gap - DIAL_START + 720) % 360) - gap;
    const { min, max } = this._c;
    return min + clamp(a / DIAL_SWEEP, 0, 1) * (max - min);
  }

  _nearest(raw) {
    if (!this._c.range) return "value";
    const { low, high } = this._v;
    if (raw <= low) return "low";
    if (raw >= high) return "high";
    return raw - low <= high - raw ? "low" : "high";
  }

  _move(raw) {
    if (this._drag === "tied") {
      const step = this._c.step;
      if (Math.abs(raw - this._v.low) < step / 2) return;
      this._drag = raw < this._v.low ? "low" : "high";
    }
    this._selected = this._drag;
    this._set(this._drag, raw);
  }

  _nudge(id, dir) {
    this._set(id, this._v[id] + dir * this._c.step);
  }

  /** Snap to a step, stay in bounds, and never let low pass high. */
  _set(id, raw) {
    const { min, max, step } = this._c;
    const lo = id === "high" ? Math.max(min, this._v.low) : min;
    const hi = id === "low" ? Math.min(max, this._v.high) : max;
    const v = clamp(Number((Math.round(raw / step) * step).toFixed(2)), lo, hi);
    const changed = v !== this._v[id];
    this._v[id] = v;
    this._paint();
    if (!changed) return;
    const detail = this._c.range ? { low: this._v.low, high: this._v.high } : { temperature: v };
    this.dispatchEvent(new CustomEvent("dial-change", { detail, bubbles: true, composed: true }));
  }

  _paint() {
    const c = this._c;
    const root = this.shadowRoot;
    const cur = c.current != null && c.current >= c.min && c.current <= c.max ? c.current : null;
    if (cur != null) for (const p of root.querySelectorAll(".current")) p.setAttribute("d", this._arc(cur, cur) + "h.01");
    let over = false;
    for (const [id, v] of Object.entries(this._v)) {
      // Heat fills up to its target, cool fills down to it; the stretch the
      // room still has to cover is drawn solid.
      const end = id === "high" || c.fill === "end";
      root.querySelector(`.soft.${id}`).setAttribute("d", end ? this._arc(v, c.max) : this._arc(c.min, v));
      const active = root.querySelector(`.active.${id}`);
      const busy = cur != null && c.fill !== "none" && (end ? cur > v : cur < v);
      active.setAttribute("d", busy ? (end ? this._arc(v, cur) : this._arc(cur, v)) : "");
      over = over || busy;
      const h = root.querySelector(`.handle.${id}`);
      const [x, y] = this._point(v);
      h.setAttribute("transform", `translate(${x} ${y})`);
      h.setAttribute("aria-valuenow", v);
      h.setAttribute("aria-valuetext", `${this._fmt(v)}${c.unit}`);
      const t = root.querySelector(`.target.${id}`);
      t.querySelector(".num").textContent = this._fmt(v);
      t.classList.toggle("selected", id === this._selected);
      if (c.range) t.setAttribute("aria-pressed", id === this._selected);
    }
    root.querySelector(".current.over").classList.toggle("show", over);
    // The selected handle on top, so it can be grabbed when the two overlap.
    if (!this._drag && c.range) {
      const h = root.querySelector(`.handle.${this._selected}`);
      if (h.nextElementSibling && !h.matches(":focus")) h.parentNode.append(h);
    }
  }
}

const DIAL_STYLES = `
  :host { display: block; }
  .dial { position: relative; width: 100%; max-width: 280px; margin: 4px auto 0; --low: ${HEAT_COLOR}; --high: ${COOL_COLOR}; }
  svg { display: block; width: 100%; overflow: visible; }
  path { fill: none; stroke-linecap: round; stroke-width: 24px; }
  .dial > svg { pointer-events: none; }
  .bg { stroke: rgba(127, 127, 127, .28); }
  .arc.value { stroke: var(--value); }
  .arc.low { stroke: var(--low); }
  .arc.high { stroke: var(--high); }
  .soft { opacity: .5; }
  .inactive .arc { display: none; }
  .current { stroke: var(--primary-text-color, #212121); stroke-width: 8px; opacity: .5; }
  .current.over { display: none; stroke: #fff; opacity: .9; }
  .current.over.show { display: block; }
  .hit { stroke: transparent; stroke-width: 48px; pointer-events: stroke; cursor: pointer; touch-action: none; }
  .handle { pointer-events: all; cursor: grab; touch-action: none; outline: none; }
  .grab { fill: transparent; }
  .knob { fill: #fff; stroke: rgba(0, 0, 0, .18); stroke-width: 1px; }
  .handle:focus-visible .knob { stroke: var(--primary-color, #03a9f4); stroke-width: 4px; }
  .info { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center;
    justify-content: center; gap: 6px; pointer-events: none; }
  .targets { display: flex; gap: 20px; }
  button { font: inherit; color: inherit; background: none; border: none; padding: 0; cursor: pointer;
    pointer-events: auto; -webkit-tap-highlight-color: transparent; }
  .target { display: flex; align-items: flex-start; font-size: 46px; line-height: 1; opacity: .55; transition: opacity .18s;
    font-variant-numeric: tabular-nums; }
  .target.selected { opacity: 1; }
  .target sup { font-size: 15px; line-height: 1.3; margin-left: 1px; }
  .target:focus-visible, .step:focus-visible { outline: 2px solid var(--primary-color, #03a9f4); outline-offset: 3px; border-radius: 8px; }
  .now { font-size: 14px; color: var(--secondary-text-color, #727272); }
  .buttons { position: absolute; left: 0; right: 0; bottom: 4px; display: flex; justify-content: center; gap: 20px; pointer-events: none; }
  .step { width: 44px; height: 44px; border-radius: 50%; border: 1px solid rgba(127, 127, 127, .5);
    display: inline-flex; align-items: center; justify-content: center; }
  .step svg { width: 22px; height: 22px; }
  .step path { fill: currentColor; }
`;

if (!customElements.get("scene-builder-dial")) customElements.define("scene-builder-dial", SceneBuilderDial);

// ---- helpers -------------------------------------------------------------

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}
function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function hexToRgb(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [255, 255, 255];
}
function rgbToHex(rgb) {
  return "#" + rgb.map((c) => clamp(c, 0, 255).toString(16).padStart(2, "0")).join("");
}
function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeAttr(s) {
  return escapeHtml(s).replace(/"/g, "&quot;");
}
function cssEscape(s) {
  return String(s).replace(/["\\]/g, "\\$&");
}

const STYLES = `
  :host {
    /* The panel must be its own scroller with a fixed height, or the page
       scrolls instead and the sticky top and bottom bars scroll away with it.
       height: 100% doesn't resolve inside HA's panel host, so use the viewport. */
    display: block; height: 100vh; height: 100dvh; overflow-y: auto; -webkit-overflow-scrolling: touch;
    background: var(--primary-background-color, #f4f5f7);
    color: var(--primary-text-color, #212121);
    font-family: var(--paper-font-body1_-_font-family, -apple-system, BlinkMacSystemFont, Roboto, sans-serif);
    /* Apple Home-style tiles: translucent when off, bright when on. */
    --sb-tile-off: rgba(0, 0, 0, .05);
    --sb-tile-on: #ffffff;
    --sb-tile-on-text: #1c1c1e;
    --sb-tile-on-sub: rgba(28, 28, 30, .6);
    --sb-tile-shadow: 0 1px 3px rgba(0, 0, 0, .12);
    --sb-radius: 16px;
  }
  :host([dark]) {
    --sb-tile-off: rgba(255, 255, 255, .08);
    --sb-tile-on: rgba(255, 255, 255, .92);
    --sb-tile-shadow: none;
  }
  * { box-sizing: border-box; }
  button { font: inherit; color: inherit; }
  .hidden { display: none !important; }

  /* Top bar */
  .topbar {
    position: sticky; top: 0; z-index: 5;
    display: grid; grid-template-columns: 1fr auto 1fr; align-items: center;
    min-height: 56px; padding: 0 8px;
    background: color-mix(in srgb, var(--primary-background-color, #f4f5f7) 85%, transparent);
    backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--divider-color, rgba(0,0,0,.08));
  }
  .topbar > :first-child { justify-self: start; }
  .topbar > :last-child { justify-self: end; }
  .topbar-title { font-size: 17px; font-weight: 600; text-align: center; display: flex; flex-direction: column; align-items: center; }
  .topbar-sub { font-size: 12px; font-weight: 400; color: var(--secondary-text-color, #727272); }
  .nav-btn { display: inline-flex; align-items: center; gap: 2px; border: none; background: none; cursor: pointer;
    color: var(--primary-color, #03a9f4); font-size: 16px; padding: 8px; border-radius: 8px; }
  .nav-btn.strong { font-weight: 600; }
  .nav-btn:hover { background: var(--secondary-background-color, rgba(0,0,0,.05)); }
  .icon-btn { display: inline-flex; align-items: center; justify-content: center; border: none; background: none;
    cursor: pointer; padding: 8px; border-radius: 50%; color: var(--secondary-text-color, #727272); }
  .icon-btn:hover { background: var(--secondary-background-color, rgba(0,0,0,.06)); }
  .menu { visibility: hidden; color: inherit; }
  :host([narrow]) .menu { visibility: visible; }

  .content { max-width: 1100px; margin: 0 auto; padding: 8px 20px 32px; }
  .page-title { font-size: 30px; font-weight: 700; margin: 12px 0 16px; }
  .hint { margin: 4px 2px 8px; font-size: 13px; color: var(--secondary-text-color, #727272); }
  .note { margin-top: 20px; font-size: 13px; color: var(--secondary-text-color, #727272); }
  .warn { color: var(--error-color, #db4437); }

  /* Rooms */
  .room { margin-top: 20px; }
  .room h2 { font-size: 20px; font-weight: 700; margin: 0 0 10px 2px; }
  .room-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
  .room-head h2 { margin-bottom: 10px; }
  .room-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0 12px; }

  /* Tiles */
  .tile-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
  .tile {
    position: relative; display: flex; flex-direction: column; justify-content: space-between; gap: 10px;
    min-height: 104px; padding: 12px; border-radius: var(--sb-radius); border: none; width: 100%;
    background: var(--sb-tile-off); color: var(--primary-text-color, #212121);
    text-align: left; cursor: pointer; user-select: none; -webkit-tap-highlight-color: transparent;
    transition: background .15s, transform .08s, box-shadow .15s;
  }
  .tile:active { transform: scale(.97); }
  .tile:focus-visible { outline: 2px solid var(--primary-color, #03a9f4); outline-offset: 2px; }
  .tile.on { background: var(--sb-tile-on); color: var(--sb-tile-on-text); box-shadow: var(--sb-tile-shadow); }
  .tile.missing { opacity: .55; }
  .tile-icon {
    display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
    width: 38px; height: 38px; border-radius: 50%; border: none; padding: 0; cursor: pointer;
    background: rgba(127, 127, 127, .18); color: var(--secondary-text-color, #8e8e93);
    --mdc-icon-size: 22px;
  }
  .tile.on .tile-icon { color: var(--tile-color); background: color-mix(in srgb, var(--tile-color) 18%, transparent); }
  button.tile-icon:hover { filter: brightness(1.1); }
  /* Heat/Cool: two copies of the icon, each clipped to one diagonal half. */
  .split-icon { position: relative; display: inline-block; width: var(--mdc-icon-size, 22px); height: var(--mdc-icon-size, 22px); }
  .split-icon .half { position: absolute; inset: 0; display: flex; }
  .split-icon .cool { color: ${COOL_COLOR}; clip-path: polygon(0 0, 100% 0, 0 100%); }
  .split-icon .heat { color: ${HEAT_COLOR}; clip-path: polygon(100% 0, 100% 100%, 0 100%); }
  .tile.on .tile-icon:has(.split-icon), .sheet-icon:has(.split-icon) {
    background: linear-gradient(135deg,
      color-mix(in srgb, ${COOL_COLOR} 18%, transparent) 50%,
      color-mix(in srgb, ${HEAT_COLOR} 18%, transparent) 50%);
  }
  .tile-text { display: flex; flex-direction: column; min-width: 0; }
  .tile-name { font-size: 14px; font-weight: 600; line-height: 1.25;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .tile-state { font-size: 13px; color: var(--secondary-text-color, #8e8e93); margin-top: 2px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tile.on .tile-state { color: var(--sb-tile-on-sub); }

  /* Picker: check-off tiles */
  .tile.pick .check {
    position: absolute; top: 10px; right: 10px; width: 24px; height: 24px; border-radius: 50%;
    display: inline-flex; align-items: center; justify-content: center;
    border: 2px solid rgba(127, 127, 127, .45); color: transparent;
  }
  .tile.pick.selected .check { background: var(--primary-color, #03a9f4); border-color: var(--primary-color, #03a9f4); color: #fff; }
  /* Selected: a thick ring on the tile's edge. Unselected tiles are greyed
     out, which is what makes the selection read on light (on) tiles. */
  .tile.pick.selected { outline: 3px solid var(--primary-color, #03a9f4); outline-offset: 0; }
  .tile.pick:not(.selected) { opacity: .4; }
  .tile.pick:not(.selected):hover { opacity: .85; }

  /* Scene list */
  .scene-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
  .scene-tile {
    display: flex; align-items: center; gap: 12px; padding: 14px; min-height: 72px; width: 100%;
    border-radius: var(--sb-radius); border: none; cursor: pointer; text-align: left;
    background: var(--sb-tile-on); color: var(--sb-tile-on-text); box-shadow: var(--sb-tile-shadow);
    transition: transform .08s;
  }
  .scene-tile:active { transform: scale(.98); }
  .scene-tile .tile-state { color: var(--sb-tile-on-sub); }
  .scene-icon { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
    width: 40px; height: 40px; border-radius: 50%; --mdc-icon-size: 22px;
    background: color-mix(in srgb, var(--primary-color, #03a9f4) 16%, transparent); color: var(--primary-color, #03a9f4); }
  .scene-tile.new { background: var(--sb-tile-off); color: var(--primary-text-color, #212121); box-shadow: none; }
  .scene-tile.new .tile-state { color: var(--secondary-text-color, #8e8e93); }

  /* Inputs and buttons */
  .name-input, .search {
    width: 100%; margin-top: 12px; padding: 12px 14px; border-radius: 12px;
    border: 1px solid var(--divider-color, rgba(0,0,0,.12));
    background: var(--card-background-color, #fff); color: inherit;
  }
  .name-input { font-size: 22px; font-weight: 600; }
  .search { font-size: 16px; }
  .name-input:focus, .search:focus { outline: 2px solid var(--primary-color, #03a9f4); outline-offset: -1px; }
  .wide-btn { display: block; width: 100%; margin-top: 20px; padding: 14px; border-radius: 12px; border: none; cursor: pointer;
    background: var(--sb-tile-off); color: var(--primary-color, #03a9f4); font-size: 16px; font-weight: 600; }
  .wide-btn:hover { filter: brightness(1.05); }
  .text-btn { border: none; background: none; cursor: pointer; padding: 6px 4px;
    color: var(--primary-color, #03a9f4); font-size: 15px; }
  .text-btn.danger { color: var(--error-color, #db4437); }
  .empty { text-align: center; padding: 32px 8px; color: var(--secondary-text-color, #8e8e93); }
  .danger-zone { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px 24px; margin-top: 28px; }

  /* Bottom bar */
  .bottombar {
    position: sticky; bottom: 0; z-index: 5; padding: 10px 20px calc(10px + env(safe-area-inset-bottom, 0px));
    background: color-mix(in srgb, var(--card-background-color, #fff) 92%, transparent);
    backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
    border-top: 1px solid var(--divider-color, rgba(0,0,0,.08));
  }
  .bar-row { display: flex; gap: 8px; max-width: 1100px; margin: 0 auto; }
  .btn { flex: 1 1 0; padding: 12px; border-radius: 12px; font-size: 15px; font-weight: 600; cursor: pointer; }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  .btn.primary { flex: 2 1 0; border: none; background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }
  .btn.secondary { border: 1px solid var(--primary-color, #03a9f4); background: transparent; color: var(--primary-color, #03a9f4); }
  .status { max-width: 1100px; margin: 0 auto 8px; padding: 10px 12px; border-radius: 10px; font-size: 13px; }
  .content > .status { margin: 0 0 12px; }
  .status.ok { background: rgba(52, 199, 89, .15); color: var(--success-color, #2e7d32); }
  .status.error { background: rgba(219, 68, 55, .15); color: var(--error-color, #db4437); }

  /* Control sheet */
  .backdrop { position: fixed; inset: 0; z-index: 20; background: rgba(0, 0, 0, .45);
    display: flex; align-items: center; justify-content: center; padding: 20px; }
  .sheet { width: 100%; max-width: 440px; max-height: 85vh; overflow-y: auto; outline: none;
    background: var(--card-background-color, #fff); border-radius: 20px; padding: 16px 18px 12px;
    box-shadow: 0 12px 40px rgba(0, 0, 0, .3); }
  .sheet-head { display: flex; align-items: center; gap: 12px; }
  .sheet-icon { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
    width: 40px; height: 40px; border-radius: 50%; --mdc-icon-size: 22px;
    color: var(--tile-color); background: color-mix(in srgb, var(--tile-color) 18%, transparent); }
  .sheet-title { flex: 1; min-width: 0; }
  .sheet-name { font-size: 17px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sheet-sub { font-size: 13px; color: var(--secondary-text-color, #8e8e93); }
  .sheet-body { display: flex; flex-direction: column; gap: 16px; margin-top: 18px; transition: opacity .15s; }
  .sheet-body.is-off { opacity: .4; }
  .sheet-body .hint { margin: 0; }
  .sheet-body .preset-note { margin-top: -6px; font-size: 13px; color: var(--secondary-text-color, #8e8e93); }
  .sheet-done { display: block; width: 100%; margin-top: 20px; }
  .sheet-remove { display: block; margin: 10px auto 0; }

  /* HA-style switch */
  .switch { position: relative; width: 46px; height: 28px; flex: 0 0 auto; cursor: pointer; }
  .switch input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; z-index: 2; }
  .switch .track { position: absolute; inset: 0; border-radius: 14px;
    background: var(--switch-unchecked-track-color, rgba(127,127,127,.4)); transition: background .2s; }
  .switch .knob { position: absolute; top: 3px; left: 3px; width: 22px; height: 22px; border-radius: 50%;
    background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.3); transition: transform .2s; }
  .switch input:checked ~ .track { background: #34c759; }
  .switch input:checked ~ .knob { transform: translateX(18px); }

  /* Segmented mode buttons */
  .segmented { display: flex; flex-wrap: wrap; gap: 6px; }
  .seg { flex: 1 1 auto; min-width: 56px; padding: 9px 10px; font-size: 13px; text-transform: capitalize;
    border: none; border-radius: 10px; cursor: pointer; background: var(--sb-tile-off); color: inherit; }
  .seg.active { background: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }

  /* Sliders and dropdowns */
  .ctl { display: flex; flex-direction: column; gap: 6px; font-size: 14px; }
  .ctl.toggle { flex-direction: row; align-items: center; justify-content: space-between; }
  .ctl > span { color: var(--secondary-text-color, #727272); }
  .ctl .val { color: var(--primary-text-color, #212121); font-style: normal; font-weight: 600;
    font-variant-numeric: tabular-nums; float: right; }
  .ctl input[type=range] { width: 100%; height: 28px; accent-color: var(--primary-color, #03a9f4); }
  .ctl input[type=color] { width: 52px; height: 34px; padding: 0; border: 1px solid var(--divider-color,#ccc);
    border-radius: 8px; background: none; cursor: pointer; }
  .ctl select, .ctl input[type=text] { padding: 10px; border-radius: 10px; font-size: 15px;
    border: 1px solid var(--divider-color, rgba(0,0,0,.12)); background: var(--primary-background-color, #f4f5f7); color: inherit; }

  /* Phones */
  @media (max-width: 600px) {
    .content { padding: 4px 14px 24px; }
    .page-title { font-size: 28px; }
    .tile-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .scene-grid { grid-template-columns: 1fr; }
    .bottombar { padding-left: 14px; padding-right: 14px; }
    .backdrop { align-items: flex-end; padding: 0; }
    .sheet { max-width: none; border-radius: 20px 20px 0 0; max-height: 90vh;
      padding-bottom: calc(14px + env(safe-area-inset-bottom, 0px)); }
  }
`;

customElements.define("scene-builder-panel", SceneBuilderPanel);
