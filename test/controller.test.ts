import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { endpointFor } from "../src/endpoint.js";
import { registerModelMemory } from "../src/controller.js";
import type { LaunchPolicy } from "../src/launch.js";
import type { MemoryRecord, MemoryStore, ThinkingLevel } from "../src/store.js";

const base = "http://127.0.0.1:8317/v1";
const fakeModel = (provider = "codex-local", id = "gpt-6-sol", baseUrl = base) =>
  ({ provider, id, api: "openai-responses", baseUrl });
const defaultLaunch: LaunchPolicy = {
  cliHost: true, explicitSelection: false, sessionSelection: false, explicitThinking: false, ephemeral: false,
};

class MemoryStoreStub implements MemoryStore {
  records = new Map<string, MemoryRecord>();
  reads = 0;
  writes = 0;
  forgotten = 0;
  failRead = false;
  failWrite = false;
  async read(endpoint: { key: string; provider: string }) {
    this.reads++;
    if (this.failRead) throw new Error("private URL and credentials must never reach notifications");
    return this.records.get(endpoint.key);
  }
  async remember(endpoint: { key: string; provider: string }, modelId: string, thinkingLevel?: ThinkingLevel) {
    this.writes++;
    if (this.failWrite) throw new Error("private state must never reach notifications");
    this.records.set(endpoint.key, {
      version: 1, endpointKey: endpoint.key, provider: endpoint.provider, modelId, thinkingLevel,
      updatedAt: "2026-09-30T00:00:00.000Z",
    });
  }
  async forget(endpoint: { key: string }) { this.forgotten++; this.records.delete(endpoint.key); }
}

function harness(launch: Partial<LaunchPolicy> = {}) {
  const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
  const commands = new Map<string, any>();
  const flags = new Map<string, string | boolean>();
  const store = new MemoryStoreStub();
  const original = fakeModel();
  const candidate = fakeModel(original.provider, "gpt-6.1-sol");
  const models = new Map<string, any>([[original.id, original], [candidate.id, candidate]]);
  const notices: { message: string; type: string }[] = [];
  const state = { auth: true, selection: true, selectionError: false, selected: 0, confirm: true, thinking: "max" as ThinkingLevel };
  const ctx: any = {
    mode: "tui", model: original, scopedModels: [],
    sessionManager: { getBranch: () => [] },
    modelRegistry: { find: (_provider: string, id: string) => models.get(id), hasConfiguredAuth: () => state.auth },
    ui: { notify: (message: string, type: string) => notices.push({ message, type }), confirm: async () => state.confirm },
  };
  const notifyThinking = (level: ThinkingLevel, previousLevel: ThinkingLevel) =>
    handlers.get("thinking_level_select")?.({ type: "thinking_level_select", level, previousLevel }, ctx);
  const think = (level: ThinkingLevel) => {
    const previousLevel = state.thinking;
    state.thinking = level;
    if (level !== previousLevel) return notifyThinking(level, previousLevel);
  };
  const pi: any = {
    on(name: string, handler: any) { handlers.set(name, handler); return () => {}; },
    registerFlag(name: string, options: any) { flags.set(name, options.default); },
    getFlag(name: string) { return flags.get(name); },
    registerCommand(name: string, options: any) { commands.set(name, options); },
    getThinkingLevel() { return state.thinking; },
    setThinkingLevel(level: ThinkingLevel) { void think(level); },
    async setModel(model: any) {
      state.selected++;
      if (state.selectionError) throw new Error("private auth details");
      if (!state.selection) return false;
      const previousModel = ctx.model;
      ctx.model = model;
      void think("medium");
      await handlers.get("model_select")?.({ type: "model_select", model, previousModel, source: "set" }, ctx);
      return true;
    },
  };
  registerModelMemory(pi, { store, launch: { ...defaultLaunch, ...launch } });
  const endpoint = endpointFor(original)!;
  const seed = (id = candidate.id, thinkingLevel?: ThinkingLevel) => store.records.set(endpoint.key, {
    version: 1, endpointKey: endpoint.key, provider: endpoint.provider, modelId: id, thinkingLevel,
    updatedAt: "2026-09-30T00:00:00.000Z",
  });
  const start = (reason: SessionStartEvent["reason"] = "startup") =>
    handlers.get("session_start")!({ type: "session_start", reason }, ctx);
  const emitModelSelect = (model = candidate, source = "set", previousModel = ctx.model) =>
    handlers.get("model_select")!({ type: "model_select", model, previousModel, source }, ctx);
  const select = (source = "set", model = candidate) => {
    const previousModel = ctx.model;
    ctx.model = model;
    return emitModelSelect(model, source, previousModel);
  };
  const command = (args = "") => commands.get("endpoint-model-memory").handler(args, ctx);
  return { store, endpoint, original, candidate, models, state, notices, ctx, flags, seed, start, select, emitModelSelect, think, notifyThinking, command };
}

test("fresh startup restores same-endpoint model visibly without refreshing memory", async () => {
  const h = harness(); h.seed();
  await h.start();
  assert.equal(h.ctx.model, h.candidate);
  assert.equal(h.store.writes, 0);
  assert.equal(h.state.thinking, "medium"); // Pi handles ordinary per-model reasoning settings.
  assert.match(h.notices[0]!.message, /restored codex-local\/gpt-6\.1-sol/u);
  assert.equal(h.notices[0]!.type, "info");
});

test("no history or already-selected model retains Pi's selection", async () => {
  const h = harness(); await h.start();
  assert.equal(h.state.selected, 0);
  h.seed(h.original.id); await h.start();
  assert.equal(h.state.selected, 0);
  assert.equal(h.store.writes, 0);
});

test("an already-selected model still restores its remembered thinking without a model switch or write", async () => {
  const h = harness(); h.seed(h.original.id, "off");
  await h.start();
  assert.equal(h.state.selected, 0);
  assert.equal(h.state.thinking, "off");
  assert.equal(h.store.writes, 0);
  assert.match(h.notices[0]!.message, /thinking: off/u);
});

test("changing only thinking updates the active choice and stale notifications do not overwrite it", async () => {
  const h = harness(); await h.start();
  await h.think("high");
  await h.think("off");
  await h.notifyThinking("high", "max");
  assert.equal(h.store.writes, 2);
  const saved = await h.store.read(h.endpoint);
  assert.equal(saved?.modelId, h.original.id);
  assert.equal(saved?.thinkingLevel, "off");
});

test("thinking and model selection still persist after an in-place model object refresh", async () => {
  const h = harness(); await h.start();
  // Simulate Pi recomposing the model registry without emitting model_select.
  h.ctx.model = { ...h.original };
  assert.notEqual(h.ctx.model, h.original);
  await h.think("high");
  assert.equal(h.store.writes, 1);
  assert.equal((await h.store.read(h.endpoint))?.thinkingLevel, "high");

  // Switching to a different model still defers thinking persistence until model_select.
  h.ctx.model = h.candidate;
  await h.think("low");
  assert.equal(h.store.writes, 1);

  // Even if an earlier listener refreshes ctx.model during model_select, the refreshed active model is saved.
  const refreshedCandidate = { ...h.candidate };
  h.ctx.model = refreshedCandidate;
  await h.emitModelSelect(h.candidate, "set");
  assert.equal(h.store.writes, 2);
  assert.equal((await h.store.read(h.endpoint))?.modelId, h.candidate.id);
  assert.equal((await h.store.read(h.endpoint))?.thinkingLevel, "low");

  // A stale model_select whose identity no longer matches ctx.model is still ignored.
  await h.emitModelSelect(h.original, "set");
  assert.equal(h.store.writes, 2);
});

test("same-model clamped no-op thinking restore stays already-selected without notifying", async () => {
  const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
  const commands = new Map<string, any>();
  const flags = new Map<string, string | boolean>();
  const store = new MemoryStoreStub();
  const original = fakeModel();
  const notices: { message: string; type: string }[] = [];
  const state = { thinking: "high" as ThinkingLevel };
  const ctx: any = {
    mode: "tui", model: original, scopedModels: [],
    sessionManager: { getBranch: () => [] },
    modelRegistry: { find: () => original, hasConfiguredAuth: () => true },
    ui: { notify: (message: string, type: string) => notices.push({ message, type }), confirm: async () => true },
  };
  registerModelMemory({
    on(name: string, handler: any) { handlers.set(name, handler); return () => {}; },
    registerFlag(name: string, options: any) { flags.set(name, options.default); },
    getFlag(name: string) { return flags.get(name); },
    registerCommand(name: string, options: any) { commands.set(name, options); },
    getThinkingLevel() { return state.thinking; },
    setThinkingLevel(level: ThinkingLevel) { state.thinking = level === "max" ? "high" : level; },
    async setModel() { throw new Error("same-model restore must not call setModel"); },
  } as any, { store, launch: defaultLaunch });
  await store.remember(endpointFor(original)!, original.id, "max");
  store.writes = 0;
  await handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
  assert.equal(state.thinking, "high");
  assert.equal(store.writes, 0);
  assert.equal(notices.length, 0);
  await commands.get("endpoint-model-memory").handler("status", ctx);
  assert.match(notices.at(-1)!.message, /Last restore decision: already-selected /u);
  assert.match(notices.at(-1)!.message, /Thinking: max/u);
});

test("thinking_level_select warns on unsupported endpoints and write failures without leaking details", async () => {
  const h1 = harness();
  h1.ctx.model = fakeModel("unsupported", "model", "not a URL");
  await h1.start();
  await h1.think("low");
  assert.equal(h1.store.writes, 0);
  assert.match(h1.notices.at(-1)!.message, /choice was not saved/u);
  assert.equal(h1.notices.at(-1)!.type, "warning");

  const h2 = harness();
  await h2.start();
  h2.store.failWrite = true;
  await h2.think("low");
  assert.equal(h2.ctx.model, h2.original);
  assert.match(h2.notices.at(-1)!.message, /could not save the thinking level/u);
  assert.ok(!h2.notices.at(-1)!.message.includes("private"));
});

test("status reports saved thinking level and 'not saved' for legacy records", async () => {
  const h = harness();
  h.seed(h.candidate.id);
  Object.assign(h.store, {
    readLastSelection: async () => ({
      version: 1, endpointKey: h.endpoint.key, provider: h.candidate.provider,
      modelId: h.candidate.id, thinkingLevel: "high" as ThinkingLevel,
      updatedAt: "2026-10-14T00:00:00.000Z",
    }),
    rememberSelection: async () => { throw new Error("status must not write"); },
  });
  await h.command("status");
  const msg = h.notices.at(-1)!.message;
  assert.match(msg, /Saved: gpt-6\.1-sol\nThinking: not saved/u);
  assert.match(msg, /Last selected: codex-local\/gpt-6\.1-sol\nThinking: high/u);
});

test("new sessions restore even after an initial continue guard", async () => {
  const h = harness({ sessionSelection: true }); h.seed();
  await h.start(); assert.equal(h.store.reads, 0);
  await h.start("new"); assert.equal(h.ctx.model, h.candidate);
});

for (const reason of ["resume", "fork", "reload"] as const) {
  test(`${reason} never overwrites the session's own model`, async () => {
    const h = harness(); h.seed(); await h.start(reason);
    assert.equal(h.state.selected, 0); assert.equal(h.store.reads, 0);
  });
}
for (const type of ["message", "custom_message", "compaction", "branch_summary"]) {
  test(`existing ${type} history is not overridden`, async () => {
    const h = harness(); h.seed(); h.ctx.sessionManager.getBranch = () => [{ type }];
    await h.start(); assert.equal(h.store.reads, 0);
  });
}
for (const mode of ["print", "rpc", "json"]) {
  test(`${mode} neither restores nor records automated choices`, async () => {
    const h = harness(); h.seed(); h.ctx.mode = mode;
    await h.start(); await h.select(); await h.think("high");
    assert.equal(h.store.reads, 0); assert.equal(h.store.writes, 0);
  });
}
for (const launch of [{ cliHost: false }, { ephemeral: true }, { explicitSelection: true }]) {
  test(`startup respects launch guard ${JSON.stringify(launch)}`, async () => {
    const h = harness(launch); h.seed(); await h.start(); assert.equal(h.store.reads, 0);
  });
}

test("off disables automatic behavior; invalid flags warn without enabling it", async () => {
  const h = harness(); h.seed(); h.flags.set("endpoint-model-memory", "off");
  await h.start(); await h.select(); assert.equal(h.store.reads, 0); assert.equal(h.store.writes, 0);
  h.flags.set("endpoint-model-memory", "bad"); await h.start();
  assert.equal(h.state.selected, 0); assert.match(h.notices.at(-1)!.message, /expected 'on' or 'off'/u);
});

for (const failure of ["missing", "endpoint", "provider", "auth", "scope"]) {
  test(`unusable remembered model (${failure}) keeps the original`, async () => {
    const h = harness(); h.seed();
    if (failure === "missing") h.models.delete(h.candidate.id);
    if (failure === "endpoint") h.models.set(h.candidate.id, { ...h.candidate, baseUrl: "http://127.0.0.1:8319/v1" });
    if (failure === "provider") h.models.set(h.candidate.id, { ...h.candidate, provider: "other" });
    if (failure === "auth") h.state.auth = false;
    if (failure === "scope") h.ctx.scopedModels = [{ model: h.original }];
    await h.start();
    assert.equal(h.ctx.model, h.original); assert.equal(h.state.selected, 0);
    assert.match(h.notices.at(-1)!.message, /saved model is unavailable/u);
  });
}

test("matching scoped model is allowed and explicit thinking is preserved", async () => {
  const h = harness({ explicitThinking: true }); h.seed(h.candidate.id, "low"); h.ctx.scopedModels = [{ model: h.candidate }];
  await h.start(); assert.equal(h.ctx.model, h.candidate); assert.equal(h.state.thinking, "max");
  assert.equal(h.store.writes, 0);
  assert.match(h.notices.at(-1)!.message, /thinking: max/u);
});

test("corrupt state/selection failure warnings do not leak raw error details", async () => {
  const h = harness(); h.seed(); h.store.failRead = true;
  await h.start(); assert.equal(h.ctx.model, h.original);
  h.store.failRead = false; h.state.selectionError = true;
  await h.start(); assert.equal(h.ctx.model, h.original);
  assert.ok(h.notices.every((notice) => !notice.message.includes("private")));
  h.state.selectionError = false; h.state.selection = false;
  await h.start(); assert.equal(h.ctx.model, h.original);
  h.state.selection = true; await h.select(); // A failed restore must release recording suppression.
  assert.equal(h.store.writes, 1);
});

test("concurrent user choice while reading history is not overwritten", async () => {
  const h = harness(); h.seed();
  const saved = h.store.read.bind(h.store);
  h.store.read = async (endpoint) => {
    h.ctx.model = fakeModel("codex-local", "user-picked", base);
    return saved(endpoint);
  };
  await h.start(); assert.equal(h.ctx.model.id, "user-picked"); assert.equal(h.state.selected, 0);
});

test("a thinking choice made while reading history is not overwritten", async () => {
  const h = harness(); h.seed(h.candidate.id, "low");
  const read = h.store.read.bind(h.store);
  h.store.read = async endpoint => {
    const saved = await read(endpoint);
    await h.think("high");
    return saved;
  };
  await h.start();
  assert.equal(h.ctx.model, h.original);
  assert.equal(h.state.thinking, "high");
  assert.equal(h.state.selected, 0);
});

test("manual set/cycle update the independent endpoint, restore events do not", async () => {
  const h = harness();
  await h.select("restore"); assert.equal(h.store.writes, 0);
  await h.select("cycle");
  assert.equal((await h.store.read(h.endpoint))?.modelId, h.candidate.id);
  assert.equal((await h.store.read(h.endpoint))?.thinkingLevel, "max");
  const other = fakeModel("codex-local-8319", "gpt-6-luna", "http://127.0.0.1:8319/v1");
  await h.select("set", other);
  assert.equal((await h.store.read(endpointFor(other)!))?.modelId, "gpt-6-luna");
  assert.equal((await h.store.read(h.endpoint))?.modelId, h.candidate.id);
});

test("a failed save preserves active model and reports failure", async () => {
  const h = harness(); h.store.failWrite = true; await h.select();
  assert.equal(h.ctx.model, h.candidate); assert.match(h.notices.at(-1)!.message, /could not save/u);
  assert.ok(!h.notices.at(-1)!.message.includes("private"));
});

test("status and confirmed forget affect only the current endpoint, not Pi's active model", async () => {
  const h = harness(); h.seed();
  const other = fakeModel("other", "model", "https://other.invalid/v1");
  await h.store.remember(endpointFor(other)!, "model");
  await h.command(); assert.match(h.notices.at(-1)!.message, /Saved: gpt-6\.1-sol/u);
  h.state.confirm = false; await h.command("forget"); assert.equal(h.store.forgotten, 0);
  h.state.confirm = true; await h.command("forget"); assert.equal(await h.store.read(h.endpoint), undefined);
  assert.equal((await h.store.read(endpointFor(other)!))?.modelId, "model");
  assert.equal(h.ctx.model, h.original);
  await h.command("invalid"); assert.match(h.notices.at(-1)!.message, /Usage:/u);
});

test("unsupported selected endpoints report the exclusion without updating memory", async () => {
  const h = harness();
  await h.select("set", fakeModel("unsupported", "model", "not a URL"));
  assert.equal(h.store.writes, 0);
  assert.match(h.notices.at(-1)!.message, /choice was not saved/u);
  assert.equal(h.notices.at(-1)!.type, "warning");
});

test("status exposes the global choice even when the current endpoint is unsupported", async () => {
  const h = harness();
  h.ctx.model = fakeModel("unsupported", "startup", "not a URL");
  Object.assign(h.store, {
    readLastSelection: async () => ({
      version: 1, endpointKey: h.endpoint.key, provider: h.candidate.provider,
      modelId: h.candidate.id, updatedAt: "2026-10-14T00:00:00.000Z",
    }),
    rememberSelection: async () => { throw new Error("status must not write"); },
  });
  await h.command();
  assert.match(h.notices.at(-1)!.message, /Last selected: codex-local\/gpt-6\.1-sol/u);
  assert.match(h.notices.at(-1)!.message, /Last restore decision: not-observed/u);
});

test("a valid global choice can restore even when the startup endpoint is unsupported", async () => {
  const h = harness();
  h.ctx.model = fakeModel("unsupported", "startup", "not a URL");
  Object.assign(h.store, {
    readLastSelection: async () => ({
      version: 1, endpointKey: h.endpoint.key, provider: h.candidate.provider,
      modelId: h.candidate.id, updatedAt: "2026-10-14T00:00:00.000Z",
    }),
    rememberSelection: async () => { throw new Error("automatic restoration must not write"); },
  });
  await h.start();
  assert.equal(h.ctx.model, h.candidate);
  assert.equal(h.store.writes, 0);
});

test("a global choice matching the startup provider/model is a silent no-op", async () => {
  const h = harness();
  Object.assign(h.store, {
    readLastSelection: async () => ({
      version: 1, endpointKey: h.endpoint.key, provider: h.original.provider,
      modelId: h.original.id, updatedAt: "2026-10-14T00:00:00.000Z",
    }),
    rememberSelection: async () => { throw new Error("no-op must not write"); },
  });
  await h.start();
  assert.equal(h.ctx.model, h.original);
  assert.equal(h.state.selected, 0);
  assert.deepEqual(h.notices, []);
});

test("status explains the last restore attempt without a second restore, write or model request", async () => {
  const cases: { reason: string; prepare: (h: ReturnType<typeof harness>) => void; launch?: Partial<LaunchPolicy>; start?: "startup" | "resume" | "fork" | "reload"; skipStart?: boolean }[] = [
    { reason: "no-saved-choice", prepare: () => {} },
    { reason: "restored", prepare: h => { h.seed(); } },
    { reason: "already-selected", prepare: h => { h.seed(h.original.id); } },
    { reason: "saved-choice-unavailable", prepare: h => { h.seed(); h.state.auth = false; } },
    { reason: "restore-unavailable", prepare: h => { h.store.failRead = true; } },
    { reason: "selection-refused", prepare: h => { h.seed(); h.state.selection = false; } },
    { reason: "existing-conversation", prepare: h => { h.ctx.sessionManager.getBranch = () => [{ type: "message" }]; } },
    { reason: "session-resume-fork-or-reload", prepare: () => {}, start: "resume" },
    { reason: "disabled", prepare: h => { h.flags.set("endpoint-model-memory", "off"); } },
    { reason: "not-observed", prepare: () => {}, skipStart: true },
    { reason: "explicit-cli-selection", launch: { explicitSelection: true }, prepare: h => { h.seed(); } },
    { reason: "startup-session-selection", launch: { sessionSelection: true }, prepare: h => { h.seed(); } },
    { reason: "non-cli-host", launch: { cliHost: false }, prepare: () => {} },
    { reason: "ephemeral", launch: { ephemeral: true }, prepare: () => {} },
    { reason: "invalid-flag", prepare: h => { h.flags.set("endpoint-model-memory", "bad"); } },
    { reason: "non-tui", prepare: h => { h.ctx.mode = "rpc"; } },
    { reason: "current-model-unavailable", prepare: h => { h.ctx.model = undefined; } },
  ];
  for (const item of cases) {
    const h = harness(item.launch); item.prepare(h); if (!item.skipStart) await h.start(item.start);
    h.ctx.mode = "tui"; // Inspect a previous non-TUI decision without restoring a model.
    const selected = h.state.selected, writes = h.store.writes;
    await h.command("status");
    assert.match(h.notices.at(-1)!.message, new RegExp(`Last restore decision: ${item.reason} `, "u"));
    assert.equal(h.state.selected, selected); assert.equal(h.store.writes, writes);
    assert.ok(!h.notices.at(-1)!.message.includes("private"));
  }
});

test("diagnosis resets on reload and records a race without overriding newer selection", async () => {
  const h = harness(); h.seed();
  const read = h.store.read.bind(h.store);
  h.store.read = async endpoint => { h.ctx.model = fakeModel("other", "new-choice"); return read(endpoint); };
  await h.start(); await h.command();
  assert.match(h.notices.at(-1)!.message, /Last restore decision: selection-changed-during-read/u);
  assert.equal(h.state.selected, 0);
  await h.start("reload"); await h.command();
  assert.match(h.notices.at(-1)!.message, /Last restore decision: session-resume-fork-or-reload/u);
  assert.equal(h.state.selected, 0);
});

for (const method of ["readLastSelection", "rememberSelection"]) {
  test(`an injected store with only ${method} remains endpoint-only`, async () => {
    const h = harness(); h.seed();
    let globalCalls = 0;
    Object.assign(h.store, { [method]: async () => { globalCalls++; throw new Error("incomplete capability"); } });
    await h.start();
    assert.equal(h.ctx.model, h.candidate);
    await h.select();
    await h.command();
    assert.equal(globalCalls, 0);
    assert.equal(h.store.writes, 1);
  });
}
