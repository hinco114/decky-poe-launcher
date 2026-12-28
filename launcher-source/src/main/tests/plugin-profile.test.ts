import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parse } from "smol-toml";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ensurePluginProfile } from "../game/plugin-profile";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof fs>()),
}));
let dir: string;
const id = "2729178474";
const name = "POE2 Launcher";
const meta = "profile-metadata.json";
const settings = "profile-wrapper-settings.json";
const base = (label: string) =>
  'version = 2\n[global]\nallow_fp16 = true\n# user\n[[profile]]\nname = "' +
  label +
  '"\nmultiplier = 3\nflow_scale = 0.65\n';
const write = (file: string, data: string) =>
  fs.writeFile(join(dir, file), data);
const read = (file = "conf.toml") => fs.readFile(join(dir, file), "utf8");
beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), "deck-fg-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

it.each(["lsfg", "mako"] as const)(
  "seeds %s once and keeps edits and comments",
  async (mode) => {
    const initial =
      mode === "lsfg"
        ? base("")
        : base("mako") + "[profile.docked]\nmultiplier = 4\n";
    await write("conf.toml", initial);
    await write(
      settings,
      JSON.stringify({
        version: 1,
        profiles: { mako: { disable_hdr_exposure: true } },
      }),
    );
    await ensurePluginProfile(dir, mode, id);
    const output = await read();
    expect(output.startsWith(initial)).toBe(true);
    const rows = parse(output).profile as unknown[];
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ name, multiplier: 3, flow_scale: 0.65 });
    if (mode === "mako") {
      expect(rows[1]).toMatchObject({
        docked: { multiplier: 4 },
        active_in: expect.arrayContaining(["PathOfExile_KG.exe"]),
      });
      expect(JSON.parse(await read(meta)).profiles[name]).toMatchObject({
        steam_app_id: id,
        kind: "game",
      });
      expect(JSON.parse(await read(settings)).profiles[name]).toEqual({
        disable_hdr_exposure: true,
      });
    } else expect(rows[1]).toMatchObject({ active_in: [id] });
    const edited = output.replace(
      /multiplier = 3\nflow_scale = 0.65\n(?=[^]*$)/g,
      "multiplier = 5\nflow_scale = 0.5\n",
    );
    await write("conf.toml", edited);
    await ensurePluginProfile(dir, mode, id);
    expect(await read()).toBe(edited);
  },
);
it.each(["lsfg", "mako"] as const)(
  "does not create a %s profile for the reserved Steam ID",
  async (mode) => {
    const initial = base(mode === "lsfg" ? "" : "mako");
    await write("conf.toml", initial);
    await ensurePluginProfile(dir, mode, "4294967295");
    expect(await read()).toBe(initial);
    expect(await fs.readdir(dir)).toEqual(["conf.toml"]);
  },
);
it("preserves existing renamed Steam profiles", async () => {
  const initial = base("mako") + '[[profile]]\nname="custom"\n';
  await write("conf.toml", initial);
  await write(
    meta,
    JSON.stringify({ version: 1, profiles: { custom: { steam_app_id: id } } }),
  );
  await ensurePluginProfile(dir, "mako", id);
  expect(await read()).toBe(initial);
});
it("leaves another game's same-name profile intact", async () => {
  const initial =
    base("") + '[[profile]]\nname="POE2 Launcher"\nactive_in=["123"]\n';
  await write("conf.toml", initial);
  await ensurePluginProfile(dir, "lsfg", id);
  const result = await read();
  expect(result.startsWith(initial)).toBe(true);
  expect(parse(result).profile).toHaveLength(3);
});
it("keeps a custom LSFG profile bound by scalar AppID", async () => {
  const initial =
    base("") + '[[profile]]\nname="My profile"\nactive_in="' + id + '"\n';
  await write("conf.toml", initial);
  await ensurePluginProfile(dir, "lsfg", id);
  expect(await read()).toBe(initial);
});
it("does not overwrite broken metadata", async () => {
  await write("conf.toml", base("mako"));
  await write(meta, "{");
  await expect(ensurePluginProfile(dir, "mako", id)).rejects.toThrow();
  expect(await read()).toBe(base("mako"));
  expect(await read(meta)).toBe("{");
});
it("rolls back sidecars on a failed TOML rename", async () => {
  await write("conf.toml", base("mako"));
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementation(async (a, b) => {
    if (String(b).endsWith("conf.toml")) throw Error("locked");
    return rename(a, b);
  });
  await expect(ensurePluginProfile(dir, "mako", id)).rejects.toThrow("locked");
  expect(await fs.readdir(dir)).toEqual(["conf.toml"]);
});

it("uses LSFG engine defaults if its plugin saved no default row", async () => {
  await write("conf.toml", "version=2\n[global]\nallow_fp16=true\n");
  await ensurePluginProfile(dir, "lsfg", id);
  expect(parse(await read()).profile).toEqual([{ name, active_in: [id] }]);
});
it.each([
  "profile = [ ] # saved by Decky",
  '"profile" = [\n # saved by Decky\n]',
])(
  "seeds an explicit empty LSFG array without disturbing other tables (%s)",
  async (empty) => {
    await write(
      "conf.toml",
      `version=2\n${empty}\n[global]\nallow_fp16=true\nprofile = []\n`,
    );
    await ensurePluginProfile(dir, "lsfg", id);
    const seeded = await read();
    expect(seeded).toContain("# saved by Decky");
    expect(parse(seeded)).toMatchObject({
      global: { allow_fp16: true, profile: [] },
      profile: [{ name, active_in: [id] }],
    });
    await ensurePluginProfile(dir, "lsfg", id);
    expect(await read()).toBe(seeded);
  },
);
it.each(["lsfg", "mako"] as const)(
  "seeds a nonempty inline %s profile array without replacing existing settings",
  async (mode) => {
    const label = mode === "lsfg" ? "" : "mako";
    const previous =
      '{ name = "' +
      label +
      '", multiplier = 3, docked = { flow_scale = 1.0 } },\n' +
      '{ name = "Other", active_in = ["123"], multiplier = 4 },';
    const original =
      'version=2\n"profile" = [\n# saved\n' +
      previous +
      "\n]\n[global]\nprofile=[]\n";
    await write("conf.toml", original);
    await ensurePluginProfile(dir, mode, id);
    const seeded = await read();
    expect(seeded).toContain(previous);
    expect(seeded).toContain("# saved");
    const rows = parse(seeded).profile as { name: string }[];
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.name === name)).toMatchObject({
      multiplier: 3,
      docked: { flow_scale: 1 },
      active_in:
        mode === "mako"
          ? ["PathOfExile_KG.exe", "PathOfExile_x64_KG.exe"]
          : [id],
    });
    expect(parse(seeded).global).toEqual({ profile: [] });
    await ensurePluginProfile(dir, mode, id);
    expect(await read()).toBe(seeded);
  },
);
it("keeps large numeric IDs exact in both MAKO sidecars", async () => {
  await write("conf.toml", base("mako"));
  const otherGameId = "11721732290810740736";
  for (const file of [meta, settings])
    await write(
      file,
      '{"version":1,"profiles":{"mako":{},"Other":{"game_id":' +
        otherGameId +
        "}}}",
    );
  await ensurePluginProfile(dir, "mako", id);
  for (const file of [meta, settings]) {
    const stored = await read(file);
    expect(stored).toContain('"game_id": ' + otherGameId);
    expect(JSON.parse(stored).profiles[name]).toBeDefined();
  }
});
it("keeps floating-point types and exact integer settings in copies", async () => {
  await write(
    "conf.toml",
    base("").replace("0.65", "1.0") + "custom = 9007199254740993\n",
  );
  await ensurePluginProfile(dir, "lsfg", id);
  const copy = (await read()).split("[[profile]]").at(-1);
  expect(copy).toContain("flow_scale = 1.0");
  expect(copy).toContain("custom = 9007199254740993");
  expect(copy).toMatch(/multiplier = 3\n/);
});
it("disambiguates another shortcut matching the same MAKO executable", async () => {
  const original =
    base("mako") +
    '[[profile]]\nname="Other"\nactive_in="PathOfExile_KG.exe"\nmultiplier=4\n';
  await write("conf.toml", original);
  const other = { steam_app_id: "123", kind: "game" };
  await write(meta, JSON.stringify({ version: 1, profiles: { Other: other } }));
  for (let i = 0; i < 2; i++)
    expect(await ensurePluginProfile(dir, "mako", id)).toBe(name);
  expect((await read()).startsWith(original)).toBe(true);
  expect(parse(await read()).profile).toHaveLength(3);
  const entries = JSON.parse(await read(meta)).profiles;
  expect(entries.Other).toEqual(other);
  expect(entries[name].steam_app_id).toBe(id);
});
it("leaves manually matched MAKO profiles unmodified", async () => {
  const original =
    base("mako") +
    '[[profile]]\nname="custom"\nactive_in="pathofexile_kg.exe"\n';
  await write("conf.toml", original);
  await ensurePluginProfile(dir, "mako", id);
  expect(await read()).toBe(original);
  expect(await fs.readdir(dir)).toEqual(["conf.toml"]);
});
it("rejects invalid UTF-8 without replacing bytes", async () => {
  const bad = Buffer.concat([Buffer.from(base("") + "#"), Buffer.from([255])]);
  const file = join(dir, "conf.toml");
  await fs.writeFile(file, bad);
  await expect(ensurePluginProfile(dir, "lsfg", id)).rejects.toThrow();
  expect(await fs.readFile(file)).toEqual(bad);
});
it("preserves edits made by Decky during preparation", async () => {
  await write("conf.toml", base("mako"));
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementation(async (a, b) => {
    await rename(a, b);
    if (String(b).endsWith(meta))
      await write("conf.toml", base("mako") + "# user edit");
  });
  await expect(ensurePluginProfile(dir, "mako", id)).rejects.toThrow("changed");
  expect(await read()).toBe(base("mako") + "# user edit");
  expect(await fs.readdir(dir)).toEqual(["conf.toml"]);
});
it.each(["mako", "lsfg"] as const)(
  "serializes overlapping %s retries",
  async (mode) => {
    await write("conf.toml", base(mode === "mako" ? "mako" : ""));
    const rename = vi.spyOn(fs, "rename");
    await Promise.all(
      Array.from({ length: 5 }, () => ensurePluginProfile(dir, mode, id)),
    );
    expect(parse(await read()).profile).toHaveLength(2);
    expect(
      rename.mock.calls.filter(([, to]) => String(to).endsWith("conf.toml")),
    ).toHaveLength(1);
  },
);
it("does not commit MAKO TOML if Decky replaced the metadata before commit", async () => {
  const original = base("mako");
  await write("conf.toml", original);
  const user = JSON.stringify({
    version: 1,
    profiles: { mako: { display_name: "My default" } },
  });
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementation(async (a, b) => {
    await rename(a, b);
    if (String(b).endsWith(meta)) await write(meta, user);
  });
  await expect(ensurePluginProfile(dir, "mako", id)).rejects.toThrow("changed");
  expect(await read(meta)).toBe(user);
  expect(await read()).toBe(original);
});
it("leaves oversized clones and their metadata untouched", async () => {
  const original = base("mako") + 'custom = "' + "x".repeat(530000) + '"\n';
  await write("conf.toml", original);
  await expect(ensurePluginProfile(dir, "mako", id)).rejects.toThrow(
    "oversized",
  );
  expect(await read()).toBe(original);
  expect(await fs.readdir(dir)).toEqual(["conf.toml"]);
});
it.each([false, true])(
  "resumes interrupted MAKO setup without duplicate Steam bindings (saved wrapper %s)",
  async (saved) => {
    await write("conf.toml", base("mako"));
    const binding = JSON.stringify({
      version: 1,
      profiles: {
        [name]: {
          display_name: name,
          kind: "game",
          steam_app_id: id,
          captured_processes: ["PathOfExile_KG.exe", "PathOfExile_x64_KG.exe"],
        },
      },
    });
    const defaults = { disable_steam_overlay: false };
    const previous = { disable_steam_overlay: true };
    await write(meta, binding);
    await write(
      settings,
      JSON.stringify({
        version: 1,
        profiles: { mako: defaults, ...(saved ? { [name]: previous } : {}) },
      }),
    );
    for (let i = 0; i < 2; i++) await ensurePluginProfile(dir, "mako", id);
    expect(await read(meta)).toBe(binding);
    expect(parse(await read()).profile).toMatchObject([
      { name: "mako" },
      { name },
    ]);
    expect(JSON.parse(await read(settings)).profiles).toEqual({
      mako: defaults,
      [name]: saved ? previous : defaults,
    });
  },
);
it.each(["mako", "lsfg"] as const)(
  "recreates a deleted %s profile without editing unrelated profiles",
  async (mode) => {
    const original =
      base(mode === "mako" ? "mako" : "") +
      '[[profile]]\nname="Other"\nactive_in=["123"]\nmultiplier=4\n';
    await write("conf.toml", original);
    await ensurePluginProfile(dir, mode, id);
    const first = await read();
    await write("conf.toml", original);
    if (mode === "mako") await fs.unlink(join(dir, meta));
    await ensurePluginProfile(dir, mode, id);
    expect(await read()).toBe(first);
    expect(first.startsWith(original)).toBe(true);
  },
);
it("does not adopt another shortcut's unfinished MAKO profile", async () => {
  const original = {
    kind: "game",
    steam_app_id: "123",
    captured_processes: ["PathOfExile_KG.exe", "PathOfExile_x64_KG.exe"],
  };
  await write("conf.toml", base("mako"));
  await write(
    meta,
    JSON.stringify({ version: 1, profiles: { [name]: original } }),
  );
  await ensurePluginProfile(dir, "mako", id);
  const entries = JSON.parse(await read(meta)).profiles;
  expect(entries[name]).toEqual(original);
  expect(entries[name + "-2"].steam_app_id).toBe(id);
});
it("does not overwrite an interrupted profile if plugin edits occur during recovery", async () => {
  await write("conf.toml", base("mako"));
  await write(
    settings,
    JSON.stringify({
      version: 1,
      profiles: { mako: { disable_steam_overlay: false } },
    }),
  );
  const binding = {
    kind: "game",
    steam_app_id: id,
    captured_processes: ["PathOfExile_KG.exe", "PathOfExile_x64_KG.exe"],
  };
  await write(
    meta,
    JSON.stringify({ version: 1, profiles: { [name]: binding } }),
  );
  const edited = JSON.stringify({
    version: 1,
    profiles: { [name]: { ...binding, display_name: "edited" } },
  });
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementation(async (a, b) => {
    await rename(a, b);
    if (String(b).endsWith(settings)) await write(meta, edited);
  });
  await expect(ensurePluginProfile(dir, "mako", id)).rejects.toThrow("changed");
  expect(await read(meta)).toBe(edited);
  expect(await read()).toBe(base("mako"));
  expect(JSON.parse(await read(settings)).profiles[name]).toBeUndefined();
});
