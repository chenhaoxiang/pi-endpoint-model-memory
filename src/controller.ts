import type {
  ExtensionAPI, ExtensionContext, ModelSelectEvent, SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { endpointFor } from "./endpoint.js";
import type { EndpointModel } from "./endpoint.js";
import type { LaunchPolicy } from "./launch.js";
import type { MemoryStore, ThinkingLevel } from "./store.js";

export interface ControllerOptions {
  store: MemoryStore;
  launch: LaunchPolicy;
}

/** The factory has no filesystem/model/network side effects. */
export function registerModelMemory(pi: ExtensionAPI, options: ControllerOptions): void {
  const { store, launch } = options;
  let restoring = false;
  let observed: { model: ExtensionContext["model"]; thinkingLevel: ThinkingLevel } | undefined;
  // Session-local diagnosis only: never persisted, added to model context or used
  // to select a model. Old sessions without an observed attempt stay unknown.
  let restoreReason = "not-observed";
  const diagnosis = () => `Last restore decision: ${restoreReason} (session-local observation; not execution authentication).`;

  pi.registerFlag("endpoint-model-memory", {
    description: "Endpoint model memory: on (default) or off",
    type: "string", default: "on",
  });

  const enabled = (ctx: ExtensionContext): boolean =>
    ctx.mode === "tui" && launch.cliHost && !launch.ephemeral && pi.getFlag("endpoint-model-memory") === "on";
  const sameModelIdentity = (a: EndpointModel | undefined, b: EndpointModel | undefined): boolean =>
    a !== undefined && b !== undefined && a.provider === b.provider && a.id === b.id;

  pi.on("session_start", async (event: SessionStartEvent, ctx) => {
    const flag = pi.getFlag("endpoint-model-memory");
    if (ctx.mode === "tui" && flag !== "on" && flag !== "off") {
      ctx.ui.notify("Endpoint model memory: expected 'on' or 'off'; automatic behavior disabled.", "warning");
    }
    observed = undefined;
    if (!enabled(ctx)) {
      restoreReason = ctx.mode !== "tui" ? "non-tui" : !launch.cliHost ? "non-cli-host" : launch.ephemeral ? "ephemeral" : flag === "off" ? "disabled" : "invalid-flag";
      return;
    }
    observed = { model: ctx.model, thinkingLevel: pi.getThinkingLevel() };
    if (!["startup", "new"].includes(event.reason)) { restoreReason = "session-resume-fork-or-reload"; return; }
    if (launch.explicitSelection) { restoreReason = "explicit-cli-selection"; return; }
    if (event.reason === "startup" && launch.sessionSelection) { restoreReason = "startup-session-selection"; return; }
    if (!ctx.model) { restoreReason = "current-model-unavailable"; return; }
    if (ctx.sessionManager.getBranch().some((entry) =>
      ["message", "custom_message", "compaction", "branch_summary"].includes(entry.type))) { restoreReason = "existing-conversation"; return; }
    restoreReason = "checking-saved-choice";
    const original = ctx.model;
    const originalThinking = observed.thinkingLevel;
    const startupEndpoint = endpointFor(original);
    try {
      // An explicit provider keeps endpoint-only behavior. Without a last-choice
      // pointer, v0.1 records also remain usable without guessing global recency.
      const last = !launch.explicitProvider && store.readLastSelection && store.rememberSelection
        ? await store.readLastSelection() : undefined;
      const remembered = last ?? (startupEndpoint ? await store.read(startupEndpoint) : undefined);
      if (!remembered) { restoreReason = "no-saved-choice"; return; }
      const candidate = ctx.modelRegistry.find(remembered.provider, remembered.modelId);
      const allowed = ctx.scopedModels.length === 0 || ctx.scopedModels.some((item) =>
        item.model.provider === candidate?.provider && item.model.id === candidate?.id);
      if (!candidate || endpointFor(candidate)?.key !== remembered.endpointKey || !allowed ||
          !ctx.modelRegistry.hasConfiguredAuth(candidate)) {
        // Never fall back to an older provider when the last choice is unusable.
        restoreReason = "saved-choice-unavailable";
        ctx.ui.notify("Endpoint model memory: saved model is unavailable for its endpoint/scope; keeping Pi's selection.", "warning");
        return;
      }
      // Guard a concurrent model or thinking choice while disk state was being read.
      if (!ctx.model || ctx.model.provider !== original.provider || ctx.model.id !== original.id ||
          endpointFor(ctx.model)?.key !== startupEndpoint?.key || pi.getThinkingLevel() !== originalThinking) {
        restoreReason = "selection-changed-during-read";
        return;
      }
      const sameModel = candidate.provider === original.provider && candidate.id === original.id &&
        remembered.endpointKey === startupEndpoint?.key;
      const thinking = launch.explicitThinking ? originalThinking : remembered.thinkingLevel;
      if (sameModel && (thinking === undefined || thinking === originalThinking)) {
        restoreReason = "already-selected";
        return;
      }
      restoring = true;
      try {
        if (!sameModel && !await pi.setModel(candidate)) {
          restoreReason = "selection-refused";
          ctx.ui.notify("Endpoint model memory: model selection failed; keeping Pi's selection.", "warning");
          return;
        }
        if (thinking !== undefined) pi.setThinkingLevel(thinking);
        if (sameModel && pi.getThinkingLevel() === originalThinking) {
          restoreReason = "already-selected";
          return;
        }
        restoreReason = "restored";
        const thinkingNote = thinking === undefined ? "" : ` (thinking: ${pi.getThinkingLevel()})`;
        ctx.ui.notify(`Endpoint model memory: restored ${candidate.provider}/${candidate.id}${thinkingNote}.`, "info");
      } finally {
        observed = { model: ctx.model, thinkingLevel: pi.getThinkingLevel() };
        restoring = false;
      }
    } catch {
      restoreReason = "restore-unavailable";
      ctx.ui.notify("Endpoint model memory: could not restore saved state; keeping Pi's selection.", "warning");
    }
  });

  const rememberChoice = async (model: EndpointModel, thinkingLevel: ThinkingLevel): Promise<boolean> => {
    const endpoint = endpointFor(model);
    if (!endpoint) return false;
    if (store.readLastSelection && store.rememberSelection) await store.rememberSelection(endpoint, model.id, thinkingLevel);
    else await store.remember(endpoint, model.id, thinkingLevel);
    return true;
  };

  pi.on("model_select", async (event: ModelSelectEvent, ctx) => {
    const model = ctx.model;
    if (!enabled(ctx) || restoring || !model || !sameModelIdentity(model, event.model)) return;
    const thinkingLevel = pi.getThinkingLevel();
    observed = { model, thinkingLevel };
    if (event.source === "restore") return;
    try {
      if (!await rememberChoice(model, thinkingLevel)) {
        ctx.ui.notify("Endpoint model memory: this model has no supported configured endpoint; choice was not saved.", "warning");
      }
    } catch {
      ctx.ui.notify("Endpoint model memory: could not save the model choice; active model is unchanged.", "warning");
    }
  });

  pi.on("thinking_level_select", async (event, ctx) => {
    const model = ctx.model;
    // Pi applies a new model's default level before model_select, which records both.
    // Delayed notifications must not replay a restore or overwrite the live level.
    if (!enabled(ctx) || restoring || !model || !sameModelIdentity(observed?.model, model) ||
        event.level === observed!.thinkingLevel || event.level !== pi.getThinkingLevel()) return;
    observed = { model, thinkingLevel: event.level };
    try {
      if (!await rememberChoice(model, event.level)) {
        ctx.ui.notify("Endpoint model memory: this model has no supported configured endpoint; choice was not saved.", "warning");
      }
    } catch {
      ctx.ui.notify("Endpoint model memory: could not save the thinking level; active model is unchanged.", "warning");
    }
  });

  pi.registerCommand("endpoint-model-memory", {
    description: "Inspect the saved model and thinking level, or forget the current endpoint's choice",
    handler: async (args, ctx) => {
      const action = args.trim() || "status";
      if (!["status", "forget"].includes(action)) {
        ctx.ui.notify("Usage: /endpoint-model-memory [status|forget]", "warning");
        return;
      }
      if (ctx.mode !== "tui") return;
      const endpoint = ctx.model ? endpointFor(ctx.model) : undefined;
      const latestSelection = async (): Promise<string> => {
        if (!(store.readLastSelection && store.rememberSelection)) return "No globally remembered selection.";
        try {
          const last = await store.readLastSelection();
          return last
            ? `Last selected: ${last.provider}/${last.modelId}\nThinking: ${last.thinkingLevel ?? "not saved"}\nLast updated: ${last.updatedAt}`
            : "No globally remembered selection.";
        } catch {
          return "Last selected: unavailable (saved state is corrupt or unreadable).";
        }
      };
      if (!endpoint) {
        if (action === "forget") {
          ctx.ui.notify("Endpoint model memory: the current model has no supported configured endpoint.", "warning");
        } else {
          const state = enabled(ctx) ? "enabled" : "disabled";
          ctx.ui.notify(`Endpoint model memory (${state}): current model has no supported configured endpoint.\n${await latestSelection()}\n${diagnosis()}`, "info");
        }
        return;
      }
      try {
        if (action === "forget") {
          if (await ctx.ui.confirm("Forget endpoint model memory?", "Remove this endpoint's saved choice and clear it if it is the last selected provider/model? The active model and Pi defaults will not change.")) {
            const result = await store.forget(endpoint);
            ctx.ui.notify("Endpoint model memory: current endpoint's choice removed.", "info");
            if (result && "lastSelectionUnavailable" in result && result.lastSelectionUnavailable) {
              ctx.ui.notify("Endpoint model memory: last selection could not be accessed; its saved bytes were preserved.", "warning");
            }
          }
          return;
        }
        const record = await store.read(endpoint);
        const state = enabled(ctx) ? "enabled" : "disabled";
        const current = record
          ? `Saved: ${record.modelId}\nThinking: ${record.thinkingLevel ?? "not saved"}\nUpdated: ${record.updatedAt}`
          : "No saved model for this endpoint.";
        const latest = await latestSelection();
        ctx.ui.notify(`Endpoint model memory (${state}): ${endpoint.provider} [${endpoint.key.slice(0, 12)}]\n${current}\n${latest}\n${diagnosis()}`, "info");
      } catch {
        ctx.ui.notify(`Endpoint model memory: could not access saved state.\n${diagnosis()}`, "warning");
      }
    },
  });
}
