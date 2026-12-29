import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, isAbsolute } from "node:path";
import { Engine } from "./engine.ts";
import { commandOf } from "./commands.ts";
import { options, scopes, type Settings } from "./config.ts";
import { transport, type NativeProviders, type RequestScope } from "./transport.ts";
import { RelevanceGate } from "./relevance.ts";
import { Models } from "./models.ts";
import type { Turn, Intelligence } from "./types.ts";

export interface SessionEvent {
  kind: "recall" | "capture" | "compact" | "tool";
  visible?: string;
  recent?: readonly { source: string; user: string }[];
  structured?: boolean;
  skipGate?: boolean;
  person: string;
  project: string;
  source: string;
  at: string;
  user: string;
  answer: string;
  ids: string[];
}
function nativeModels(providers: NativeProviders, signal: AbortSignal): Intelligence {
  const at = (target: RequestScope) =>
    new Models(transport((name, budget) => providers.authorize(name, target, budget), fetch, signal));
  return {
    form(turn, notes) {
      return at({ scope: turn.scope, session: turn.session }).form(turn, notes);
    },
    review(reason, notes, turns, proposed) {
      const scope = turns[0]?.scope ?? notes[0]?.scope;
      if (!scope) return Promise.resolve([]);
      const session = reason === "conflict" || reason === "compaction" ? turns[0]?.session : undefined;
      return at({ scope, session }).review(reason, notes, turns, proposed);
    },
  };
}
/** One owner-bound installation. Never send model credentials or the file system path down to workers. */
export class Service {
  readonly dir: string;
  readonly file: string;
  #settings: Settings = options.parse({});
  #engine?: Engine;
  #owner = "";
  #stopping = false;
  #controller?: AbortController;
  #switching = false;
  #error = "";
  #gate?: RelevanceGate;
  #lastRecall = "Not yet checked";
  #generation = 0;
  private clearGate() {
    this.#generation++;
    this.#gate?.clear();
    this.#lastRecall = "Not yet checked";
  }
  readonly #provider: NativeProviders | Intelligence;
  constructor(dir: string, provider: NativeProviders | Intelligence) {
    this.dir = dir;
    this.file = join(dir, "config.json");
    this.#provider = provider;
    if (!existsSync(this.file)) return;
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      if (typeof data.owner !== "string" || !data.owner) throw new Error();
      this.#owner = data.owner;
      this.#settings = options.parse(data.settings);
      this.open();
    } catch {
      this.#error = "Could not start. Check the vault, credentials and saved configuration.";
    }
  }
  get online() {
    return !!this.#engine && !this.#switching && !this.#stopping;
  }
  private validate(settings: Settings) {
    if (!settings.enabled) return;
    if (!isAbsolute(settings.vault) || !statSync(settings.vault).isDirectory())
      throw new Error("Choose an existing absolute vault path.");
    if (settings.zone) new Intl.DateTimeFormat("en", { timeZone: settings.zone });
  }
  private persist() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, randomUUID() + ".tmp");
    writeFileSync(tmp, JSON.stringify({ owner: this.#owner, settings: this.#settings }), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(tmp, this.file);
  }
  private open() {
    const cfg = this.#settings;
    if (!cfg.enabled || this.#stopping) return;
    this.validate(cfg);
    const root = join(realpathSync(cfg.vault), cfg.folder);
    const id = createHash("sha256")
      .update(JSON.stringify([this.#owner, root]))
      .digest("hex");
    this.#controller = new AbortController();
    const models =
      "form" in this.#provider ? this.#provider : nativeModels(this.#provider, this.#controller.signal);
    this.#engine = new Engine(root, join(this.dir, id + ".sqlite"), cfg, models);
    if (cfg.autoRecall && "authorize" in this.#provider)
      this.#gate = new RelevanceGate(this.#provider, this.#controller.signal, cfg);
    this.#engine.start();
  }
  private async stop() {
    const old = this.#engine;
    this.#engine = undefined;
    this.clearGate();
    this.#gate = undefined;
    this.#controller?.abort();
    await old?.close();
  }
  async close() {
    this.#stopping = true;
    await this.stop();
  }
  async control(owner: string, action: "load" | "save" | "rebuild" | "review", value: string) {
    if (this.#owner && owner !== this.#owner) throw new Error("Another owner manages this vault.");
    if (this.#switching) throw new Error("Memory settings are being saved.");
    const ready = "form" in this.#provider || (await this.#provider.ready());
    const jevReady = ready || ("authorize" in this.#provider && (await this.#provider.ready("typesafe")));
    if (this.#switching || this.#stopping || (this.#owner && this.#owner !== owner))
      throw new Error("Settings unavailable");
    if (!this.#owner) this.#settings.capture = ready;
    if (action === "save") {
      const raw = JSON.parse(value);
      // Session controls may have changed since a settings panel was opened.
      const cfg = options.parse({
        // An older control panel doesn't know the new fields. Don't reset them.
        ...this.#settings,
        ...raw,
        projects: this.#settings.projects,
        temporary: this.#settings.temporary,
      });
      this.validate(cfg);
      if (cfg.enabled && cfg.capture && !ready)
        throw new Error(
          "Automatic extraction requires one standard Global TypeSafe and OpenRouter sign-in in Pi Roam with Use access.",
        );
      this.#switching = true;
      try {
        await this.stop();
        this.#owner = owner;
        this.#settings = cfg;
        this.persist();
        this.open();
        this.#error = "";
      } catch (e) {
        this.#error = "Check the vault path and file permissions.";
        throw e;
      } finally {
        this.#switching = false;
      }
    }
    if (action === "rebuild") this.#engine?.rebuild();
    if (action === "review") {
      if (!this.#settings.capture) throw new Error("Enable automatic extraction first.");
      this.#engine?.consolidate();
    }
    return JSON.stringify({
      settings: this.#settings,
      online: !!this.#engine,
      notes: this.#engine?.size,
      queue: this.#engine?.queue.stats(),
      error: this.#error,
      ready,
      jevReady,
      lastRecall: this.#lastRecall,
    });
  }
  async event(session: string, event: SessionEvent, authorized: () => boolean = () => true) {
    const engine = this.#engine,
      cfg = this.#settings;
    if (!engine || !this.#owner || event.person !== this.#owner || !this.online || !authorized()) return "";
    // Older workers accept plain text. Only the memory part belongs in history.
    const p = event.project;
    // A /memory command can return feedback even when it just disabled memory.
    const reply = (timing: string, memory = "") =>
      event.structured
        ? JSON.stringify({ timing, memory, available: scopes(cfg, session, p).length > 0 })
        : [timing, memory].filter(Boolean).join("\n");
    const cmd = event.kind === "recall" ? commandOf(event.user) : null;
    if (cmd?.[1].toLowerCase() === "memory") {
      const mode = cmd[2]?.trim().toLowerCase();
      if (mode === "temporary" || mode === "resume") {
        cfg.temporary = cfg.temporary.filter((s) => s !== session);
        if (mode === "temporary") {
          engine.invalidate();
          cfg.temporary.push(session);
          engine.queue.purgeSession(session);
        }
      } else if (p && mode && ["combined", "project", "off"].includes(mode)) {
        cfg.projects[p] = mode as "combined" | "project" | "off";
        if (mode === "off") {
          engine.invalidate();
          engine.queue.cancel("project:" + p);
        }
      } else
        return reply(
          "Use /memory temporary or /memory resume. In a project: /memory combined, /memory project or /memory off.",
        );
      this.clearGate();
      this.persist();
      return reply(`Memory setting applied: ${mode}.`);
    }
    const scope = scopes(cfg, session, p)[0];
    if (!scope) return "";
    const source = (s: string) => `${session}:${s}`;
    const t: Turn = {
      id: source(event.source),
      session,
      scope,
      at: event.at,
      zone: engine.zone,
      user: event.user,
      assistant: event.answer,
    };
    if (event.kind === "tool") {
      if (!cfg.memoryTools) return "";
      try {
        return JSON.stringify(engine.tool(t, p, JSON.parse(event.user)));
      } catch {
        return JSON.stringify({ error: "Unable to read memory" });
      }
    }
    if (event.kind === "recall") {
      if (cmd) {
        if (["forget", "correct"].includes(cmd[1].toLowerCase())) this.clearGate();
        if (cmd[1].toLowerCase() === "recall") {
          if (event.skipGate) return reply(engine.clock(t, p));
          const memory = engine.explicit(t, p, cmd[2] ?? "");
          const timing = engine.clock(t, p);
          return memory
            ? reply(timing, memory)
            : reply([timing, "No matching memories."].filter(Boolean).join("\n"));
        }
        return reply(engine.command(t, p));
      }
      const timing = engine.clock(t, p);
      if (event.skipGate || !cfg.autoRecall || !this.#gate || !engine.canRecall(t, p)) return reply(timing);
      const gate = this.#gate;
      const generation = this.#generation;
      const decision = await gate.check(t, engine.recent(t, p, event.recent ?? []));
      // Never return the result of an outstanding request after a privacy change.
      if (
        this.#engine !== engine ||
        this.#gate !== gate ||
        !this.online ||
        generation !== this.#generation ||
        !authorized() ||
        !engine.canRecall(t, p)
      )
        return "";
      if (decision !== "yes") {
        this.#lastRecall =
          decision === "no" ? "Skipped" : decision === "timeout" ? "Timed out" : "Jev unavailable";
        return reply(timing);
      }
      const context = engine.context(t, p, event.visible ?? "");
      this.#lastRecall = context ? "Included memories" : "No new matches";
      return reply(timing, context);
    }
    if (event.kind === "compact") engine.compact(scope, session, t.id, event.ids.map(source));
    else engine.capture(t);
    return "";
  }
}
