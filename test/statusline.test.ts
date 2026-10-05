import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import statusline from "../extensions/statusline.ts";
import { ProviderUsageCache } from "../src/provider-cache.ts";
import { credentialFingerprint } from "../src/accounts.ts";

// The interactive settings menu resolves colors from pi's global theme singleton
// (getSettingsListTheme() throws "Theme not initialized" otherwise). Real pi sessions
// call this at startup; tests must do it once too.
initTheme();
const cacheRoot = mkdtempSync(join(tmpdir(), "pi-statusline-test-"));
let cacheNumber = 0;
const testCache = () => new ProviderUsageCache(join(cacheRoot, String(cacheNumber++)));
const testSettings = (settings: object) => {
  const path = join(cacheRoot, `settings-${cacheNumber++}.json`);
  writeFileSync(path, JSON.stringify({ version: 1, ...settings }));
  return path;
};
after(() => rmSync(cacheRoot, { recursive: true, force: true }));

test("stops the live timer when settled or the footer is disposed", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let footer: { dispose?: () => void } | undefined;
  let cleared = 0;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  globalThis.setInterval = ((_: () => void) => 1) as typeof setInterval;
  globalThis.clearInterval = ((_: ReturnType<typeof setInterval>) => { cleared++; }) as typeof clearInterval;
  try {
    const pi = {
      on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
      registerCommand: () => {},
      getThinkingLevel: () => "off",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    } as never;
    const ctx = {
      cwd: process.cwd(),
      ui: {
        setFooter: (factory: any) => {
          footer = factory?.(
            { requestRender: () => {} },
            { fg: (_: string, text: string) => text },
            { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
          );
        },
        notify: () => {},
      },
    } as never;

    statusline(pi, testCache(), join(cacheRoot, "defaults.json"));
    await handlers.get("session_start")!({}, ctx);
    const now = Date.now();
    handlers.get("turn_start")!({ timestamp: now });
    handlers.get("agent_settled")!({});
    assert.equal(cleared, 1);

    handlers.get("turn_start")!({ timestamp: now });
    footer?.dispose?.();
    // Disposing also stops the independent git-status poll interval alongside the time tick.
    assert.equal(cleared, 3);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("renders emoji segments with themed semantic colors", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const execCalls: unknown[][] = [];
  let colorMode = "truecolor";
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const pi = {
    on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
    registerCommand: () => {},
    getThinkingLevel: () => "medium",
    exec: async (...args: unknown[]) => {
      execCalls.push(args);
      return {
        code: 0,
        stdout: "# branch.ab +2 -1\0" + "1 .M N... modified.ts\0" + "? untracked.ts\0",
        stderr: "",
      };
    },
  } as never;
  const ctx = {
    cwd: process.cwd(),
    model: { id: "gpt-5.6-terra", provider: "openai-codex", reasoning: true },
    modelRegistry: { isUsingOAuth: () => true, getApiKeyForProvider: async () => undefined },
    getContextUsage: () => ({ tokens: 110_000, percent: 55, contextWindow: 200_000 }),
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => [] },
    ui: {
      setFooter: (factory: any) => {
        footer = factory?.(
          { requestRender: () => {} },
          {
            fg: (role: string, text: string) => `<${role}>${text}</${role}>`,
            getColorMode: () => colorMode,
            getFgAnsi: (role: string) => ({
              success: "\x1b[38;2;0;255;0m",
              warning: "\x1b[38;2;255;165;0m",
              error: "\x1b[38;2;255;0;0m",
            } as Record<string, string>)[role] ?? "\x1b[39m",
          },
          { getGitBranch: () => "main", getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
        );
      },
      notify: () => {},
    },
  } as never;

  statusline(pi, testCache(), join(cacheRoot, "defaults.json"));
  await handlers.get("session_start")!({}, ctx);
  const initial = footer!.render(500)[0]!;
  // Subscription (openai-codex + OAuth) hides the throughput ledger at idle; quota bars carry it.
  assert.equal(initial.includes(" t/s"), false);
  for (const label of ["🪟  </muted><success>55.0%/200K"]) assert.ok(initial.includes(label));
  assert.ok(initial.includes("📁 pi-statusline</muted><dim> > </dim><accent>main</accent> <warning>● 2</warning> <warning>↓1</warning> <accent>↑2</accent>"));
  assert.deepEqual(execCalls[0], ["git", ["status", "--porcelain=v2", "--branch", "-z"], { cwd: process.cwd(), timeout: 2_000 }]);
  assert.equal(initial.includes("5h"), false);
  assert.equal(initial.includes("wk"), false);
  const now = Date.now();
  handlers.get("turn_start")!({ timestamp: now - 1_000 });
  await handlers.get("turn_end")!({ message: { role: "assistant", usage: { input: 850, output: 74 } } }, ctx);
  const resetAt = String(Math.floor((Date.now() + 3_600_000) / 1_000));
  handlers.get("after_provider_response")!({ headers: {
    "x-codex-primary-used-percent": "60",
    "x-codex-primary-window-minutes": "60",
    "x-codex-primary-reset-at": resetAt,
    "x-codex-secondary-used-percent": "80",
    "x-codex-secondary-window-minutes": "10080",
    "x-codex-secondary-reset-at": resetAt,
  } }, ctx);
  const line = footer!.render(1_000)[0]!;
  for (const icon of ["📁", "🤖", "🧠", "🪟"]) assert.ok(line.includes(icon));
  assert.ok(line.includes("1h"));
  assert.ok(line.includes("wk"));
  assert.equal(line.includes("5h"), false);
  assert.ok(line.includes("\x1b[38;2;"));
  assert.ok(line.includes("╺"));
  assert.ok(line.includes("╴"));
  assert.equal(line.includes("◖"), false);
  assert.equal(line.includes("◗"), false);
  assert.equal(line.split("↻").length - 1, 2);
  assert.ok(line.includes("<dim> > </dim>"));
  assert.ok(line.includes("<dim> ></dim>"));
  assert.equal(line.includes(" · "), false);

  colorMode = "16";
  const semanticLine = footer!.render(1_000)[0]!;
  assert.ok(semanticLine.includes("<success>╺━━━━━━</success><dim>────╴</dim> 60%"));
  assert.ok(semanticLine.includes("<warning>╺━━━━━━━━━</warning><dim>─╴</dim> 80%"));

  await handlers.get("model_select")!({}, ctx);
  assert.equal(footer!.render(500)[0]!.includes(" t/s"), false);
  footer?.dispose?.();
});

test("loads Anthropic limits at session start", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const entries: unknown[] = [];
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  let request: [string, RequestInit | undefined] | undefined;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    request = [String(input), init];
    return {
      ok: true,
      json: async () => ({
        five_hour: { utilization: 0, resets_at: null },
        seven_day: { utilization: 41, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
      }),
    } as Response;
  }) as typeof fetch;
  try {
    const pi = {
      on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
      registerCommand: () => {},
      getThinkingLevel: () => "off",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    } as never;
    const ctx = {
      cwd: process.cwd(),
      model: { id: "claude-opus-4-8", provider: "anthropic", reasoning: true },
      modelRegistry: { isUsingOAuth: () => true, getApiKeyForProvider: async () => "access-token" },
      getContextUsage: () => undefined,
      hasPendingMessages: () => false,
      sessionManager: { getBranch: () => entries },
      ui: {
        setFooter: (factory: any) => {
          footer = factory?.(
            { requestRender: () => {} },
            { fg: (_: string, text: string) => text, getColorMode: () => "16", getFgAnsi: () => "" },
            { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
          );
        },
        notify: () => {},
      },
    } as never;

    statusline(pi, testCache(), join(cacheRoot, "defaults.json"));
    await handlers.get("session_start")!({}, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(request?.[0], "https://api.anthropic.com/api/oauth/usage");
    assert.equal((request?.[1]?.headers as Record<string, string>)["anthropic-beta"], "oauth-2025-04-20");
    const line = footer!.render(500)[0]!;
    assert.ok(line.includes("5h ╶"));
    assert.ok(line.includes("0% used"), "a reset 5h window stays visible at zero");
    assert.ok(line.includes("wk ╺"));
    assert.equal(entries.length, 0, "unscoped quota is not persisted in session history");
  } finally {
    footer?.dispose?.();
    globalThis.fetch = originalFetch;
  }
});

test("ignores provider refreshes from a replaced session", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let release!: (response: Response) => void;
  let stale = false;
  let staleReads = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => new Promise<Response>((resolve) => { release = resolve; })) as typeof fetch;
  try {
    const pi = {
      on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
      registerCommand: () => {},
      getThinkingLevel: () => "off",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      appendEntry: () => {},
    } as never;
    const context = (trackStaleness = false) => ({
      cwd: process.cwd(),
      get model() {
        if (trackStaleness && stale) staleReads++;
        return { id: "claude", provider: "anthropic" };
      },
      modelRegistry: {
        isUsingOAuth: () => true,
        getApiKeyForProvider: async () => "access-token",
        getAvailable: () => [{ provider: "anthropic", id: "claude" }],
      },
      getContextUsage: () => undefined,
      hasPendingMessages: () => false,
      sessionManager: { getBranch: () => [] },
      ui: {
        setFooter: (factory: any) => factory?.(
          { requestRender: () => {} },
          { fg: (_: string, text: string) => text, getColorMode: () => "16" },
          { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
        ),
        notify: () => {},
      },
    }) as never;

    statusline(pi, testCache(), join(cacheRoot, "defaults.json"));
    await handlers.get("session_start")!({}, context(true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    stale = true;
    await handlers.get("session_start")!({}, context());
    release(new Response(JSON.stringify({
      five_hour: { utilization: 25, resets_at: Date.now() + 3_600_000 },
      seven_day: { utilization: 50, resets_at: Date.now() + 86_400_000 },
    }), { status: 200 }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(staleReads, 0, "a late refresh must not read a stale extension context");
    handlers.get("session_shutdown")!({});
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("never restores unscoped Anthropic quotas from session history", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const entries: unknown[] = [];
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const pi = {
    on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
    registerCommand: () => {},
    getThinkingLevel: () => "off",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
  } as never;
  const ctx = {
    cwd: process.cwd(),
    model: { id: "claude-opus-4-8", provider: "anthropic", reasoning: true },
    modelRegistry: { isUsingOAuth: () => true, getApiKeyForProvider: async () => undefined },
    getContextUsage: () => undefined,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => entries },
    ui: {
      setFooter: (factory: any) => {
        footer = factory?.(
          { requestRender: () => {} },
          { fg: (_: string, text: string) => text, getColorMode: () => "16", getFgAnsi: () => "" },
          { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
        );
      },
      notify: () => {},
    },
  } as never;

  statusline(pi, testCache(), join(cacheRoot, "defaults.json"));
  await handlers.get("session_start")!({}, ctx);
  const resetAt = String(Math.floor((Date.now() + 3_600_000) / 1_000));
  handlers.get("after_provider_response")!({ headers: {
    "anthropic-ratelimit-unified-5h-utilization": "0.23",
    "anthropic-ratelimit-unified-5h-reset": resetAt,
    "anthropic-ratelimit-unified-7d-utilization": "0.41",
    "anthropic-ratelimit-unified-7d-reset": resetAt,
  } }, ctx);
  for (const entry of entries as Array<Record<string, unknown>>) entry.timestamp = new Date().toISOString();
  await handlers.get("session_start")!({}, ctx);

  const line = footer!.render(500)[0]!;
  assert.equal(entries.length, 0);
  assert.equal(line.includes("5h ╺"), false);
  assert.equal(line.includes("wk ╺"), false);
  assert.equal(line.split("↻").length - 1, 0);
  assert.equal(line.includes("—"), false);
  assert.equal(line.includes(""), false);
  assert.equal(line.includes("⎇"), false);
  footer?.dispose?.();
});

test("estimates prefill speed from the outgoing payload on the first prompt", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const pi = {
    on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
    registerCommand: () => {},
    getThinkingLevel: () => "off",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  } as never;
  const ctx = {
    cwd: process.cwd(),
    model: { id: "llama-local", provider: "llama-cpp", baseUrl: "http://localhost:8080/v1" },
    modelRegistry: { isUsingOAuth: () => false, getApiKeyForProvider: async () => undefined },
    getContextUsage: () => undefined,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => [] },
    ui: {
      setFooter: (factory: any) => {
        footer = factory?.(
          { requestRender: () => {} },
          { fg: (_: string, text: string) => text, getColorMode: () => "16", getFgAnsi: () => "" },
          { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
        );
      },
      notify: () => {},
    },
  } as never;

  statusline(pi, testCache(), join(cacheRoot, "defaults.json"));
  await handlers.get("session_start")!({}, ctx);
  // First prompt: `context` only sees the user message; the payload adds the system prompt.
  handlers.get("context")!({ messages: [{ role: "user", content: "tiny" }] });
  handlers.get("before_provider_request")!({ payload: { messages: [
    { role: "system", content: "s".repeat(119_996) },
    { role: "user", content: "tiny" },
  ] } });
  handlers.get("turn_start")!({ timestamp: Date.now() - 1_000 });

  const line = footer!.render(500)[0]!;
  assert.ok(/↑~30\.0k/.test(line), `expected payload-based prefill rate, got: ${line}`);
  footer?.dispose?.();
});

test("estimates throughput from response text when a provider reports no usage", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const pi = {
    on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
    registerCommand: () => {},
    getThinkingLevel: () => "off",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  } as never;
  const ctx = {
    cwd: process.cwd(),
    model: { id: "llama-local", provider: "llama-cpp", baseUrl: "http://localhost:8080/v1" },
    modelRegistry: { isUsingOAuth: () => false, getApiKeyForProvider: async () => undefined },
    getContextUsage: () => undefined,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => [] },
    ui: {
      setFooter: (factory: any) => {
        footer = factory?.(
          { requestRender: () => {} },
          { fg: (_: string, text: string) => text, getColorMode: () => "16", getFgAnsi: () => "" },
          { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
        );
      },
      notify: () => {},
    },
  } as never;

  statusline(pi, testCache(), testSettings({ segments: { throughput: true } }));
  await handlers.get("session_start")!({}, ctx);
  handlers.get("context")!({ messages: [{ role: "user", content: "a".repeat(400) }] });
  const now = Date.now();
  handlers.get("turn_start")!({ timestamp: now - 1_000 });
  await handlers.get("turn_end")!({
    message: { role: "assistant", usage: { input: 0, output: 0 }, content: [{ type: "text", text: "b".repeat(200) }] },
  }, ctx);

  const line = footer!.render(500)[0]!;
  assert.ok(line.includes("↑~100"));
  assert.ok(line.includes("↓~50"));
  footer?.dispose?.();
});

test("shows an API token ledger (not a bogus prompt rate) for hosted providers when idle", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const pi = {
    on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
    registerCommand: () => {},
    getThinkingLevel: () => "off",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  } as never;
  const ctx = {
    cwd: process.cwd(),
    model: { id: "claude-sonnet-4-5", provider: "anthropic", baseUrl: "https://api.anthropic.com" },
    modelRegistry: { isUsingOAuth: () => false, getApiKeyForProvider: async () => undefined },
    getContextUsage: () => undefined,
    hasPendingMessages: () => false,
    sessionManager: {
      getBranch: () => [{
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 7_400, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.021 } },
        },
      }],
    },
    ui: {
      setFooter: (factory: any) => {
        footer = factory?.(
          { requestRender: () => {} },
          { fg: (_: string, text: string) => text, getColorMode: () => "16", getFgAnsi: () => "" },
          { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
        );
      },
      notify: () => {},
    },
  } as never;

  statusline(pi, testCache(), testSettings({ segments: { throughput: true } }));
  await handlers.get("session_start")!({}, ctx);
  handlers.get("context")!({ messages: [{ role: "user", content: "a".repeat(30_000) }] });
  const now = Date.now();
  handlers.get("turn_start")!({ timestamp: now - 1_000 });
  await handlers.get("turn_end")!({
    message: { role: "assistant", usage: { input: 7_400, output: 200 }, content: [{ type: "text", text: "b".repeat(800) }] },
  }, ctx);
  handlers.get("agent_settled")!({});

  const line = footer!.render(500)[0]!;
  assert.ok(line.includes("🧾"), `expected API token ledger, got: ${line}`);
  assert.ok(line.includes("$0.021"), `expected session cost, got: ${line}`);
  assert.ok(!/↑\d+ ↓\d+ t\/s/.test(line), `should not show a bogus prompt rate, got: ${line}`);
  footer?.dispose?.();
});

test("renders a fresh active provider beneath the session line without duplicate quota", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    five_hour: { utilization: 25, resets_at: Date.now() + 3_600_000 },
    seven_day: { utilization: 50, resets_at: Date.now() + 86_400_000 },
  }), { status: 200 })) as typeof fetch;
  try {
    const pi = {
      on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
      registerCommand: () => {},
      getThinkingLevel: () => "off",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      appendEntry: () => {},
    } as never;
    const ctx = {
      cwd: process.cwd(),
      model: { id: "claude", provider: "anthropic" },
      modelRegistry: {
        isUsingOAuth: () => true,
        getApiKeyForProvider: async () => "access-token",
        getAvailable: () => [{ provider: "anthropic" }],
      },
      getContextUsage: () => undefined,
      hasPendingMessages: () => false,
      sessionManager: { getBranch: () => [] },
      ui: {
        setFooter: (factory: any) => {
          footer = factory?.(
            { requestRender: () => {} },
            { fg: (_: string, text: string) => text, getColorMode: () => "16" },
            { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
          );
        },
        notify: () => {},
      },
    } as never;

    statusline(pi, testCache(), join(cacheRoot, "defaults.json"));
    await handlers.get("session_start")!({}, ctx);
    assert.ok(footer!.render(500)[1]?.includes("anthropic usage unavailable"), "provider should render before its usage fetch completes");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const lines = footer!.render(500);
    assert.equal(lines.length, 2);
    assert.equal(lines[0]!.includes("5h"), false, `active session line duplicated quota: ${lines[0]}`);
    assert.ok(lines[1]!.includes("anthropic 5h"), `missing provider row: ${lines[1]}`);
    assert.ok(lines[1]!.includes("wk"), `provider windows were not preserved: ${lines[1]}`);
    assert.equal(footer!.render(1).length, 2, "narrow widths must retain the provider row");
  } finally {
    footer?.dispose?.();
    globalThis.fetch = originalFetch;
  }
});

test("shows a tracked provider's last-known cross-session cache at startup", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const configPath = join(cacheRoot, "tracked-cache.json");
  writeFileSync(configPath, JSON.stringify({ providerTracking: { selected: { anthropic: true }, order: ["anthropic"] } }));
  const clock = Date.now() - 60_000;
  const cache = new ProviderUsageCache(join(cacheRoot, String(cacheNumber++)), 10_000, 10_000, () => clock);
  await cache.refresh(`anthropic:${credentialFingerprint("anthropic", "scoped-token")}`, async () => ({ limits: [{ label: "5h", used: 0.25 }] }));
  const pi = {
    on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
    registerCommand: () => {},
    getThinkingLevel: () => "off",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  } as never;
  const ctx = {
    cwd: process.cwd(),
    model: { id: "glm", provider: "zai" },
    modelRegistry: {
      // Another process using this same credential supplied the account-scoped cache.
      isUsingOAuth: () => true,
      getApiKeyForProvider: async (provider: string) => provider === "anthropic" ? "scoped-token" : undefined,
      getAvailable: () => [{ provider: "zai", id: "glm" }, { provider: "anthropic", id: "claude" }],
    },
    getContextUsage: () => undefined,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => [] },
    ui: {
      setFooter: (factory: any) => {
        footer = factory?.(
          { requestRender: () => {} },
          { fg: (_: string, text: string) => text, getColorMode: () => "16" },
          { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
        );
      },
      notify: () => {},
    },
  } as never;

  statusline(pi, cache, configPath);
  await handlers.get("session_start")!({}, ctx);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const providerRow = footer!.render(500)[1]!;
  assert.match(providerRow, /anthropic \(\d+m\) 5h/);
  assert.equal(providerRow.includes("cached"), false);
  footer?.dispose?.();
});

test("shows a humanised 'log in' row for anthropic when not logged in, never stale numbers", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const configPath = join(cacheRoot, "not-logged-in.json");
  writeFileSync(configPath, JSON.stringify({ providerTracking: { selected: { anthropic: true }, order: ["anthropic"] } }));
  let clock = 1_000_000;
  const cache = new ProviderUsageCache(join(cacheRoot, String(cacheNumber++)), 10_000, 10_000, () => clock);
  // Stale usage left behind by a previous login (the exact wrong display this guards against).
  await cache.refresh("anthropic", async () => ({ limits: [{ label: "5h", used: 0 }, { label: "wk", used: 1 }] }));
  clock += 6 * 60_000;
  const pi = {
    on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
    registerCommand: () => {},
    getThinkingLevel: () => "off",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  } as never;
  const ctx = {
    cwd: process.cwd(),
    model: { id: "glm", provider: "zai" },
    modelRegistry: {
      isUsingOAuth: () => false,
      getApiKeyForProvider: async () => undefined,
      getAvailable: () => [{ provider: "zai", id: "glm" }],
    },
    getContextUsage: () => undefined,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => [] },
    ui: {
      setFooter: (factory: any) => {
        footer = factory?.(
          { requestRender: () => {} },
          { fg: (_: string, text: string) => text, getColorMode: () => "16" },
          { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
        );
      },
      notify: () => {},
    },
  } as never;

  statusline(pi, cache, configPath);
  await handlers.get("session_start")!({}, ctx);
  const lines = footer!.render(500);
  assert.ok(lines.some((line) => line.includes("anthropic log in")), `expected a 'log in' row, got: ${JSON.stringify(lines)}`);
  assert.ok(!lines.some((line) => line.includes("100%")), `stale quota leaked into the footer: ${JSON.stringify(lines)}`);
  footer?.dispose?.();
});

test("keeps active quota on the session line when provider tracking is disabled", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const configPath = join(cacheRoot, "tracking-disabled.json");
  writeFileSync(configPath, JSON.stringify({ providerTracking: { enabled: false } }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    five_hour: { utilization: 25, resets_at: Date.now() + 3_600_000 },
    seven_day: { utilization: 50, resets_at: Date.now() + 86_400_000 },
  }), { status: 200 })) as typeof fetch;
  try {
    const pi = {
      on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
      registerCommand: () => {},
      getThinkingLevel: () => "off",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      appendEntry: () => {},
    } as never;
    const ctx = {
      cwd: process.cwd(),
      model: { id: "claude", provider: "anthropic" },
      modelRegistry: {
        isUsingOAuth: () => true,
        getApiKeyForProvider: async () => "access-token",
        getAvailable: () => [{ provider: "anthropic" }],
      },
      getContextUsage: () => undefined,
      hasPendingMessages: () => false,
      sessionManager: { getBranch: () => [] },
      ui: {
        setFooter: (factory: any) => {
          footer = factory?.(
            { requestRender: () => {} },
            { fg: (_: string, text: string) => text, getColorMode: () => "16" },
            { getGitBranch: () => null, getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
          );
        },
        notify: () => {},
      },
    } as never;

    statusline(pi, testCache(), configPath);
    await handlers.get("session_start")!({}, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(footer!.render(500)[0]!.includes("5h"));
  } finally {
    footer?.dispose?.();
    globalThis.fetch = originalFetch;
  }
});

// Harness for the /statusline command: registers the extension, drives the settings app through
// the stubbed ctx.ui.custom, and exposes the captured component + notifications.
function settingsHarness(options: { mode?: string; settingsPath?: string; interactive?: boolean; importInput?: string; importConfirmed?: boolean } = {}) {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const notifications: Array<[string, string]> = [];
  const doneResults: unknown[] = [];
  const footerStates: boolean[] = [];
  let commandDef: { handler: (args: string, ctx: any) => Promise<void>; getArgumentCompletions?: unknown } | undefined;
  let customCount = 0;
  let component: { render: (width: number) => string[]; handleInput?: (data: string) => void; dispose?: () => void } | undefined;
  const pi = {
    on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
    registerCommand: (_name: string, def: any) => { commandDef = def; },
    getThinkingLevel: () => "off",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    appendEntry: () => {},
  } as never;
  const ctx = {
    mode: options.mode ?? "tui",
    cwd: process.cwd(),
    model: { id: "claude", provider: "anthropic" },
    modelRegistry: {
      isUsingOAuth: () => false,
      getApiKeyForProvider: async () => undefined,
      getAvailable: () => [{ provider: "anthropic" }, { provider: "openai-codex" }],
    },
    getContextUsage: () => undefined,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => [] },
    ui: {
      setFooter: (factory: unknown) => footerStates.push(Boolean(factory)),
      notify: (message: string, level: string) => notifications.push([message, level]),
      editor: async () => options.importInput,
      confirm: async () => options.importConfirmed ?? true,
      custom: (factory: any) => {
        customCount++;
        let finish: ((result: unknown) => void) | undefined;
        const pending = options.interactive ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve();
        component = factory({ requestRender: () => {} }, {}, {}, (result: unknown) => {
          doneResults.push(result ?? null);
          finish?.(result);
        });
        return pending;
      },
    },
  } as never;

  statusline(pi, testCache(), options.settingsPath);
  return {
    handlers, notifications, doneResults, footerStates, ctx,
    get commandDef() { return commandDef!; },
    get customCount() { return customCount; },
    get component() { return component!; },
  };
}

// Raw terminal sequences translated by the extension's parseKey bridge.
const K = {
  enter: "\r", space: " ", escape: "\x1b", save: "s", discard: "d",
  down: "\x1b[B", up: "\x1b[A", end: "\x1b[F", home: "\x1b[H",
} as const;

test("bare /statusline in tui opens the settings app once at the root without legacy args", async () => {
  const h = settingsHarness();
  await h.handlers.get("session_start")!({}, h.ctx);

  assert.equal(h.commandDef.getArgumentCompletions, undefined, "legacy on/off/toggle completions must be removed");
  await h.commandDef.handler("", h.ctx);
  assert.equal(h.customCount, 1, "bare /statusline must open ctx.ui.custom exactly once");
  assert.equal(h.notifications.length, 0, "opening the app must not notify");
  const root = h.component.render(100);
  for (const label of ["Statusline & Providers", "Display", "Icons", "Reset all settings to default"]) {
    assert.ok(root.some((line) => line.includes(label)), `root screen missing ${label}: ${JSON.stringify(root)}`);
  }
});

test("non-empty tui args give one deterministic no-arguments notice; non-tui modes require the terminal UI", async () => {
  const tui = settingsHarness();
  await tui.handlers.get("session_start")!({}, tui.ctx);
  await tui.commandDef.handler("on", tui.ctx);
  assert.equal(tui.customCount, 0, "legacy arguments must not open or mutate anything");
  assert.equal(tui.notifications.length, 1, "exactly one notice for unexpected arguments");
  assert.match(tui.notifications[0]![0], /no arguments/i);

  for (const mode of ["rpc", "json", "print"]) {
    const off = settingsHarness({ mode });
    await off.handlers.get("session_start")!({}, off.ctx);
    await off.commandDef.handler("", off.ctx);
    assert.equal(off.customCount, 0, `${mode} mode must not open the interactive UI`);
    assert.equal(off.notifications.length, 1, `${mode} mode must notify rather than silently no-op`);
    assert.match(off.notifications[0]![0], /interactive terminal/i);
  }
});

test("saving a changed draft persists it; discarding leaves the file untouched", async () => {
  const savePath = join(cacheRoot, "save-flow.json");
  const h = settingsHarness({ settingsPath: savePath });
  await h.handlers.get("session_start")!({}, h.ctx);
  await h.commandDef.handler("", h.ctx);
  const input = h.component.handleInput!;
  input(K.enter);   // open Providers
  input(K.space);   // toggle statusline enabled -> draft.enabled = false
  input(K.escape);  // back to root
  input(K.escape);  // dirty -> confirm-close prompt
  input(K.save);    // save
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.ok(existsSync(savePath), "save must persist the settings file");
  assert.equal(JSON.parse(readFileSync(savePath, "utf8")).enabled, false, "persisted draft must reflect the toggle");
  assert.equal(h.doneResults.length, 1, "a successful save closes the app");
  assert.equal(h.footerStates.at(-1), false, "saving Disabled must leave the live footer removed");

  const enablePath = join(cacheRoot, "enable-flow.json");
  writeFileSync(enablePath, JSON.stringify({ version: 1, enabled: false }));
  const e = settingsHarness({ settingsPath: enablePath });
  await e.handlers.get("session_start")!({}, e.ctx);
  await e.commandDef.handler("", e.ctx);
  e.component.handleInput!(K.enter);
  e.component.handleInput!(K.space);
  e.component.handleInput!(K.escape);
  e.component.handleInput!(K.escape);
  e.component.handleInput!(K.save);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(e.footerStates.at(-1), true, "saving Enabled must install the live footer immediately");

  const discardPath = join(cacheRoot, "discard-flow.json");
  const d = settingsHarness({ settingsPath: discardPath });
  await d.handlers.get("session_start")!({}, d.ctx);
  await d.commandDef.handler("", d.ctx);
  const dInput = d.component.handleInput!;
  dInput(K.enter);
  dInput(K.space);
  dInput(K.escape);
  dInput(K.escape);
  dInput(K.discard);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(existsSync(discardPath), false, "discard must not write settings");
  assert.equal(d.doneResults.length, 1, "discard closes the app without saving");
});

test("import exits the overlay for confirmation, applies settings, and returns with a clean or preserved draft", async () => {
  for (const confirmed of [false, true]) {
    const path = join(cacheRoot, `import-flow-${confirmed}.json`);
    writeFileSync(path, JSON.stringify({ version: 1, enabled: true }));
    const h = settingsHarness({ settingsPath: path, interactive: true, importConfirmed: confirmed,
      importInput: JSON.stringify({ version: 1, enabled: true, separators: { main: "IMPORTED" } }) });
    await h.handlers.get("session_start")!({}, h.ctx);
    const pending = h.commandDef.handler("", h.ctx);
    h.component.handleInput!(K.enter);
    h.component.handleInput!(K.space); // dirty draft: disabled
    h.component.handleInput!(K.escape);
    for (let i = 0; i < 4; i++) h.component.handleInput!(K.down);
    h.component.handleInput!(K.enter); // Import settings
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.customCount, 2, "must reopen the settings overlay after the built-in dialog");
    assert.equal(h.doneResults[0], "import");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).separators?.main, confirmed ? "IMPORTED" : undefined);
    assert.equal(h.component.render(100).some((line) => line.includes("— unsaved")), !confirmed);
    h.component.handleInput!(K.escape);
    if (!confirmed) h.component.handleInput!(K.discard);
    await pending;
    assert.equal(h.footerStates.at(-1), true, "footer must be restored on final close");
    await h.handlers.get("session_shutdown")!({}, h.ctx);
  }
});

test("an injected storage failure leaves the settings file unwritten and the save path uncommitted", async () => {
  const blocked = join(cacheRoot, "blocked-file");
  writeFileSync(blocked, "not a directory");
  const failPath = join(blocked, "statusline.json"); // parent is a file -> mkdir/write throws
  const h = settingsHarness({ settingsPath: failPath });
  await h.handlers.get("session_start")!({}, h.ctx);
  await h.commandDef.handler("", h.ctx);
  const input = h.component.handleInput!;
  input(K.enter);
  input(K.space);
  input(K.escape);
  input(K.escape);
  input(K.save);
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(existsSync(failPath), false, "a failed save must not create a partial file");
  assert.equal(h.doneResults.length, 0, "a failed save must not close the app (stays on the prompt)");
  assert.ok(h.component.render(100).some((line) => line.includes("Save failed:")), "the failure must surface in the prompt");
});

test("tracks every selected provider's usage simultaneously, not just the active model's", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let footer: { dispose?: () => void; render: (width: number) => string[] } | undefined;
  const originalFetch = globalThis.fetch;
  const codexToken = `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } })).toString("base64url")}.s`;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("anthropic.com")) {
      return new Response(JSON.stringify({
        five_hour: { utilization: 10, resets_at: Date.now() + 3_600_000 },
        seven_day: { utilization: 20, resets_at: Date.now() + 86_400_000 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 3_600, reset_at: Math.floor(Date.now() / 1_000) + 3_600 } },
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const pi = {
      on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
      registerCommand: () => {},
      getThinkingLevel: () => "off",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      appendEntry: () => {},
    } as never;
    const ctx = {
      cwd: process.cwd(),
      // The active model is Codex, not Anthropic. Before the fix, this alone hid Anthropic's row
      // (and any provider row but the active one) no matter what the settings menu had selected.
      model: { id: "gpt-5-codex", provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api/codex" },
      modelRegistry: {
        isUsingOAuth: (model: { provider: string }) => model.provider === "anthropic",
        getApiKeyForProvider: async (provider: string) => (provider === "openai-codex" ? codexToken : "access-token"),
        getAvailable: () => [
          { provider: "anthropic", id: "claude" },
          { provider: "openai-codex", id: "gpt-5-codex", baseUrl: "https://chatgpt.com/backend-api/codex" },
          { provider: "openrouter", id: "api-model" },
        ],
      },
      getContextUsage: () => undefined,
      hasPendingMessages: () => false,
      sessionManager: { getBranch: () => [] },
      ui: {
        setFooter: (factory: any) => {
          footer = factory?.(
            { requestRender: () => {} },
            { fg: (_: string, text: string) => text, getColorMode: () => "16" },
            { getGitBranch: () => null, getAvailableProviderCount: () => 2, onBranchChange: () => () => {} },
          );
        },
        notify: () => {},
      },
    } as never;

    statusline(pi, testCache(), testSettings({ providers: { scope: "selected" } }));
    await handlers.get("session_start")!({}, ctx);
    assert.equal(footer!.render(500).some((line) => line.includes("openrouter usage unavailable")), false, "API-only loading must not show a subscription placeholder");
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const lines = footer!.render(500);
    assert.equal(lines.some((line) => line.startsWith("openrouter")), false, "API key without a budget must not create a provider row");
    assert.ok(lines.some((line) => line.includes("anthropic") && line.includes("5h")), `expected an anthropic row despite Codex being active, got: ${JSON.stringify(lines)}`);
    assert.ok(lines.some((line) => line.includes("openai-codex")), `expected an openai-codex row, got: ${JSON.stringify(lines)}`);
  } finally {
    footer?.dispose?.();
    globalThis.fetch = originalFetch;
  }
});

test("refreshes git status on an interval independent of turn activity", async () => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let intervalCallback: (() => void) | undefined;
  let intervalMs: number | undefined;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    intervalCallback = fn;
    intervalMs = ms;
    return 1;
  }) as typeof setInterval;
  globalThis.clearInterval = (() => {}) as typeof clearInterval;
  let execCount = 0;
  try {
    const pi = {
      on: (event: string, handler: (...args: any[]) => unknown) => handlers.set(event, handler),
      registerCommand: () => {},
      getThinkingLevel: () => "off",
      exec: async () => {
        execCount++;
        return { code: 0, stdout: "", stderr: "" };
      },
    } as never;
    const ctx = {
      cwd: process.cwd(),
      ui: {
        setFooter: (factory: any) => {
          factory?.(
            { requestRender: () => {} },
            { fg: (_: string, text: string) => text },
            { getGitBranch: () => "main", getAvailableProviderCount: () => 1, onBranchChange: () => () => {} },
          );
        },
        notify: () => {},
      },
    } as never;

    statusline(pi, testCache(), join(cacheRoot, "defaults.json"));
    await handlers.get("session_start")!({}, ctx);
    const countAfterStart = execCount;
    assert.ok(intervalCallback, "expected a periodic git refresh interval");
    assert.equal(intervalMs, 10_000);

    intervalCallback!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(execCount, countAfterStart + 1);

    intervalCallback!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(execCount, countAfterStart + 2);
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("navigates into Display and Icons via the command handler; clean Escape closes without a dialog", async () => {
  const h = settingsHarness();
  await h.handlers.get("session_start")!({}, h.ctx);
  await h.commandDef.handler("", h.ctx);
  const input = h.component.handleInput!;

  // Navigate down to Separators (index 1) and open it.
  input(K.down);
  input(K.enter);
  const sepLines = h.component.render(100);
  assert.ok(sepLines.some((line) => line.includes("Display")), `expected Display header, got: ${JSON.stringify(sepLines)}`);
  // Rows are prefixed with ">" (selected) or " " — text-based, no ANSI color dependency.
  assert.ok(sepLines.some((line) => line.includes("> Quick presets")), "selected-row indicator must be plain text");

  // Escape back to root.
  input(K.escape);
  const rootAfterSep = h.component.render(100);
  for (const label of ["Statusline & Providers", "Display", "Icons", "Reset all settings to default"]) {
    assert.ok(rootAfterSep.some((line) => line.includes(label)), `root must show ${label} after backing out of Display`);
  }

  // Navigate down twice to Icons (index 2) and open it.
  input(K.down);
  input(K.down);
  input(K.enter);
  const emojiLines = h.component.render(100);
  assert.ok(emojiLines.some((line) => line.includes("Icons")), `expected Icons header, got: ${JSON.stringify(emojiLines)}`);

  // Escape back to root.
  input(K.escape);
  const rootAfterEmojis = h.component.render(100);
  assert.ok(rootAfterEmojis.some((line) => line.includes("Statusline & Providers")), "root must be restored after backing out of Icons");

  // A clean Escape at root (no dirty changes) must close the app without a confirm dialog.
  input(K.escape);
  assert.equal(h.doneResults.length, 1, "clean Escape at root must close the app");
  assert.equal(h.notifications.length, 0, "clean close must not notify");
});

test("Providers screen via command handler lists all discovered providers", async () => {
  const h = settingsHarness();
  await h.handlers.get("session_start")!({}, h.ctx);
  await h.commandDef.handler("", h.ctx);
  const input = h.component.handleInput!;

  // Open Providers (first root row, already selected at index 0).
  input(K.enter);
  const lines = h.component.render(200);
  // The harness modelRegistry exposes anthropic and openai-codex; both must appear.
  assert.ok(lines.some((line) => line.includes("anthropic")), `Providers screen must list anthropic: ${JSON.stringify(lines)}`);
  assert.ok(lines.some((line) => line.includes("openai-codex")), `Providers screen must list openai-codex: ${JSON.stringify(lines)}`);
  // No row should contain the term "catalog-only" or come from outside getAvailable().
  assert.equal(lines.some((line) => line.includes("catalog-only")), false, "catalog-only providers must not appear");
});

test("disabled polling, extension statuses and Git survive settings close", async () => {
  const oldSet = globalThis.setInterval, oldClear = globalThis.clearInterval, oldFetch = globalThis.fetch;
  const timers = new Map<number, () => void>();
  let timerId = 0, fetches = 0, gitCalls = 0, footer: any, component: any, command: any;
  (globalThis as any).setInterval = (fn: () => void) => { const id = ++timerId; timers.set(id, fn); return id; };
  (globalThis as any).clearInterval = (id: number) => timers.delete(id);
  globalThis.fetch = async () => { fetches++; return new Response(JSON.stringify({ data: { limits: [{ type: "TOKENS_LIMIT", percentage: 42 }] } })); };
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = { on: (e: string, h: (...args: any[]) => any) => handlers.set(e, h), registerCommand: (_: string, def: any) => { command = def; }, getThinkingLevel: () => "off", appendEntry() {}, exec: async () => { gitCalls++; return { code: 0, stdout: "", stderr: "" }; } } as never;
  const model = { id: "test", provider: "other" };
  const ctx: any = { mode: "tui", cwd: cacheRoot, model, modelRegistry: { getAvailable: () => [model, { id: "glm", provider: "zai" }], isUsingOAuth: () => false, getApiKeyForProvider: async () => "synthetic-key" }, getContextUsage: () => undefined, hasPendingMessages: () => false, sessionManager: { getBranch: () => [] }, ui: { notify() {}, setFooter(factory: any) { footer?.dispose?.(); footer = factory?.({ requestRender() {} }, { fg: (_: string, t: string) => t }, { getGitBranch: () => "main", onBranchChange: () => () => {}, getExtensionStatuses: () => new Map([["test", "extension ready"]]) }); }, custom(factory: any) { component = factory({ requestRender() {}, terminal: { rows: 40 } }, { fg: (_: string, t: string) => t }, {}, () => {}); return Promise.resolve(); } } };
  try {
    statusline(pi, testCache(), testSettings({ providers: { enabled: false, records: { zai: { enabled: false } } }, extras: { extensionStatuses: true, sessionElapsed: true } }));
    await handlers.get("session_start")!({}, ctx); await new Promise(r => setImmediate(r));
    assert.equal(fetches, 0, "disabled non-active provider is not fetched");
    assert.match(footer.render(100).join("\n"), /extension ready/);
    const timerCount = timers.size;
    await command.handler("", ctx);
    component.handleInput(K.escape); component.dispose();
    assert.equal(timers.size, timerCount, "both Git and elapsed timers resume on close");
    const before = gitCalls;
    for (const callback of [...timers.values()]) callback();
    await new Promise(r => setImmediate(r));
    assert.ok(gitCalls > before, "Git polling resumes after footer disposal/reinstallation");
    assert.equal(fetches, 0);
    ctx.model = { id: "glm", provider: "zai" };
    await handlers.get("model_select")!({}, ctx); await new Promise(r => setImmediate(r));
    assert.equal(fetches, 1, "active session quota can refresh with optional tracking off");
    assert.match(footer.render(200).join("\n"), /42%/);
  } finally {
    await handlers.get("session_shutdown")?.({}, ctx); footer?.dispose?.();
    globalThis.setInterval = oldSet; globalThis.clearInterval = oldClear; globalThis.fetch = oldFetch;
  }
});
