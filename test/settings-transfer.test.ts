import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_STATUSLINE_SETTINGS } from "../src/settings/defaults.ts";
import { saveStatuslineSettings } from "../src/settings/storage.ts";
import { exportStatuslineSettings, importStatuslineSettings, parseSettingsImport } from "../src/settings/transfer.ts";

function harness(dir: string, input: string | undefined, confirmed = true) {
  const messages: Array<[string, string]> = [];
  let confirms = 0;
  const ctx = { cwd: dir, ui: {
    editor: async () => input,
    confirm: async () => { confirms++; return confirmed; },
    select: async () => undefined,
    notify: (message: string, level: string) => messages.push([message, level]),
  } } as never;
  return { ctx, messages, get confirms() { return confirms; } };
}

test("export copies the saved JSON, reports its path, and handles missing file/clipboard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "statusline-transfer-"));
  try {
    const path = join(dir, "statusline.json"), h = harness(dir, undefined);
    saveStatuslineSettings(DEFAULT_STATUSLINE_SETTINGS, path);
    let copied = "";
    await exportStatuslineSettings(h.ctx, path, async (text) => { copied = text; });
    assert.equal(copied, readFileSync(path, "utf8"));
    assert.match(h.messages.at(-1)![0], /copied to clipboard/);
    assert.ok(h.messages.at(-1)![0].includes(path));
    await exportStatuslineSettings(h.ctx, path, async () => { throw new Error("no clipboard"); });
    assert.match(h.messages.at(-1)![0], /use the file path/);
    await exportStatuslineSettings(h.ctx, join(dir, "absent.json"), async () => assert.fail("must not copy"));
    assert.match(h.messages.at(-1)![0], /nothing copied/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("import replaces only statusline settings after confirmation and backs up exact original bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "statusline-transfer-"));
  try {
    const path = join(dir, "statusline.json"), other = join(dir, "settings.json");
    const original = '{"version":1,"enabled":true}\n';
    writeFileSync(path, original);
    writeFileSync(other, '{"unrelated":true}');
    const imported = structuredClone(DEFAULT_STATUSLINE_SETTINGS);
    imported.enabled = false;
    imported.separators.main = " | ";
    writeFileSync(join(dir, "import me.json"), `\uFEFF${JSON.stringify(imported)}`);
    for (const input of ['"import me.json"', JSON.stringify(imported)]) {
      const h = harness(dir, input);
      assert.equal(await importStatuslineSettings(h.ctx, path, (settings) => saveStatuslineSettings(settings, path), true), true);
      assert.equal(h.confirms, 1);
      assert.equal(JSON.parse(readFileSync(path, "utf8")).enabled, false);
      assert.equal(JSON.parse(readFileSync(path, "utf8")).separators.main, " | ");
    }
    const backups = readdirSync(dir).filter((name) => name.endsWith(".bak"));
    assert.equal(backups.length, 2);
    assert.ok(backups.some((name) => readFileSync(join(dir, name), "utf8") === original));
    assert.equal(statSync(join(dir, backups[0]!)).mode & 0o777, 0o600);
    assert.equal(readFileSync(other, "utf8"), '{"unrelated":true}');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cancelled, unsafe, malformed, unrelated and failed imports never replace current settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "statusline-transfer-"));
  try {
    const path = join(dir, "statusline.json"), original = '{"version":1,"enabled":true}';
    writeFileSync(path, original);
    const inputs = [undefined, "", "[]", "null", "true", "42", '{"version":99,"enabled":false}',
      '{"version":1}', '{"theme":"dark"}', '{"version":1,"enabled":"no"}', '{"version":1,"providers":[]}',
      '{"version":1,"enabled":false,"nested":{"__proto__":{}}}', '{"secret":"DO-NOT-ECHO", bad}', "missing.json"];
    for (const input of inputs) {
      const h = harness(dir, input);
      assert.equal(await importStatuslineSettings(h.ctx, path, () => assert.fail("must not apply")), false);
      assert.equal(h.confirms, 0);
      assert.equal(h.messages.some(([message]) => message.includes("DO-NOT-ECHO")), false);
    }
    const cancel = harness(dir, '{"version":1,"enabled":false}', false);
    assert.equal(await importStatuslineSettings(cancel.ctx, path, () => assert.fail("must not apply")), false);
    assert.equal(readdirSync(dir).length, 1, "cancel must not create a backup");
    const failed = harness(dir, '{"version":1,"enabled":false}');
    assert.equal(await importStatuslineSettings(failed.ctx, path, () => { throw new Error("write failure"); }), false);
    assert.match(failed.messages[0]![0], /current settings were not replaced/);
    assert.match(failed.messages[0]![0], /Backup:/);
    assert.equal(readFileSync(path, "utf8"), original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("BOM JSON roundtrips Unicode/icons/windows and importing without a previous file needs no backup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "statusline-transfer-"));
  try {
    const imported = structuredClone(DEFAULT_STATUSLINE_SETTINGS);
    imported.icons.symbols.project = "🚀";
    const text = `\uFEFF${JSON.stringify(imported)}`;
    assert.deepEqual(parseSettingsImport(text), { ...imported, __unknown: {} });
    const path = join(dir, "statusline.json"), h = harness(dir, text);
    assert.equal(await importStatuslineSettings(h.ctx, path, (settings) => saveStatuslineSettings(settings, path)), true);
    assert.ok(existsSync(path));
    assert.equal(readdirSync(dir).filter((name) => name.endsWith(".bak")).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
