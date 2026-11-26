#!/usr/bin/env node
/**
 * dsh-purge Android / Linux installer.
 *
 * Pure Node ESM: no PowerShell, no external `tar`, no npm registry, no network.
 * Works inside Termux + proot-distro (Ubuntu/Debian), plain Linux, WSL, macOS.
 *
 *   node install.mjs                 # install into every DSH profile found
 *   node install.mjs --apply         # install, then patch the host immediately
 *   node install.mjs --status        # read-only report
 *   node install.mjs --revert        # restore host files from .dshpurge.bak
 *   node install.mjs --uninstall     # revert + remove plugin + profile entries
 *
 * Options: --dsh-home DIR --profile NAME --ai-base DIR --no-prompt --dry-run --force
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const PURGE = "dsh-purge";
const STAMP = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);

/* ------------------------------------------------------------------ args */
function parseArgs(argv) {
  const o = { mode: "install", flags: new Set(), opts: {} };
  const takesValue = new Set(["--dsh-home", "--profile", "--ai-base", "--payload"]);
  for (let i = 0; i < argv.length; i += 1) {
    let a = argv[i];
    if (!a.startsWith("--")) continue;
    let val;
    const eq = a.indexOf("=");
    if (eq > 0) { val = a.slice(eq + 1); a = a.slice(0, eq); }
    if (takesValue.has(a)) {
      o.opts[a.slice(2)] = val !== undefined ? val : argv[++i];
      continue;
    }
    if (a === "--status") o.mode = "status";
    else if (a === "--revert") o.mode = "revert";
    else if (a === "--uninstall") o.mode = "uninstall";
    else if (a === "--install") o.mode = "install";
    else o.flags.add(a.slice(2));
  }
  return o;
}

const ARGS = parseArgs(process.argv.slice(2));
const DRY = ARGS.flags.has("dry-run");
const FORCE = ARGS.flags.has("force");
const NO_PROMPT = ARGS.flags.has("no-prompt");
const QUIET = ARGS.flags.has("quiet");

const C = process.stdout.isTTY && !process.env.NO_COLOR
  ? { g: "\x1b[32m", y: "\x1b[33m", r: "\x1b[31m", d: "\x1b[2m", b: "\x1b[1m", x: "\x1b[0m" }
  : { g: "", y: "", r: "", d: "", b: "", x: "" };
const say = (s = "") => { if (!QUIET) process.stdout.write(`${s}\n`); };
const ok = (s) => say(`  ${C.g}✓${C.x} ${s}`);
const warn = (s) => say(`  ${C.y}!${C.x} ${s}`);
const bad = (s) => say(`  ${C.r}✗${C.x} ${s}`);
const info = (s) => say(`  ${C.d}·${C.x} ${s}`);
const head = (s) => say(`\n${C.b}${s}${C.x}`);

let failures = 0;
const fail = (s) => { failures += 1; bad(s); };

/* --------------------------------------------------------------- tar/gzip */
/** Minimal ustar reader: files, dirs, symlinks, pax path overrides. */
function untar(buf, destDir) {
  const out = { files: 0, dirs: 0, links: 0, bytes: 0 };
  let off = 0;
  let paxPath = "";
  let longName = "";
  const cstr = (b, s, n) => {
    const slice = b.subarray(s, s + n);
    const z = slice.indexOf(0);
    return Buffer.from(z >= 0 ? slice.subarray(0, z) : slice).toString("utf8");
  };
  const octal = (b, s, n) => {
    const raw = b.subarray(s, s + n);
    if (raw[0] & 0x80) { // base-256 (big number)
      let v = 0;
      for (let i = 1; i < raw.length; i += 1) v = v * 256 + raw[i];
      return v;
    }
    const s2 = cstr(b, s, n).trim();
    return s2 ? parseInt(s2, 8) : 0;
  };
  const writeFile = (rel, data, mode) => {
    const fp = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, data);
    try { fs.chmodSync(fp, mode & 0o777 || 0o644); } catch { /* noop */ }
    out.files += 1;
    out.bytes += data.length;
  };
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = cstr(h, 0, 100);
    const prefix = cstr(h, 345, 155);
    const size = octal(h, 124, 12);
    const mode = octal(h, 100, 8);
    const type = String.fromCharCode(h[156] || 48);
    const linkname = cstr(h, 157, 100);
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;

    if (type === "x" || type === "X") { // pax extended header for the next entry
      const rec = body.toString("utf8");
      const m = /(?:^|\n)\d+ path=([^\n]*)/.exec(rec);
      if (m) paxPath = m[1];
      continue;
    }
    if (type === "g") continue;
    if (type === "L") { longName = body.toString("utf8").replace(/\0+$/, ""); continue; }

    let rel = paxPath || longName || (prefix ? `${prefix}/${name}` : name);
    paxPath = ""; longName = "";
    rel = rel.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (!rel || rel === "." || rel.includes("..")) continue;
    const unsafe = path.isAbsolute(rel);
    if (unsafe) continue;

    if (type === "5") {
      fs.mkdirSync(path.join(destDir, rel), { recursive: true });
      out.dirs += 1;
      continue;
    }
    if (type === "2") {
      const fp = path.join(destDir, rel);
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      try { fs.rmSync(fp, { force: true }); fs.symlinkSync(linkname, fp); out.links += 1; } catch { /* noop */ }
      continue;
    }
    if (type === "0" || type === "\u0000" || type === "7" || type === "1") {
      writeFile(rel, Buffer.from(body), mode);
    }
  }
  return out;
}

/* --------------------------------------------------------------- dsh paths */
function findDshHome() {
  const explicit = ARGS.opts["dsh-home"];
  if (explicit) return path.resolve(explicit);
  const env = String(process.env.DSH_HOME || "").trim();
  if (env) return path.resolve(env);
  const guess = path.join(os.homedir(), ".dsh");
  return guess;
}

function readJson(fp) {
  try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; }
}

function isProfileDir(dir) {
  const pkg = readJson(path.join(dir, "package.json"));
  if (!pkg) return false;
  if (typeof pkg.name === "string" && pkg.name.startsWith("dsh-profile-")) return true;
  return Array.isArray(pkg?.dsh?.profile?.bundles);
}

function listProfiles(dshHome) {
  const root = path.join(dshHome, "profiles");
  let names = [];
  try { names = fs.readdirSync(root); } catch { return []; }
  const all = [];
  for (const n of names.sort()) {
    const dir = path.join(root, n);
    let st;
    try { st = fs.statSync(dir); } catch { continue; }
    if (!st.isDirectory()) continue;
    all.push({ name: n, dir, isProfile: isProfileDir(dir) });
  }
  const only = ARGS.opts.profile;
  if (only) return all.filter((p) => p.name === only);
  const prof = all.filter((p) => p.isProfile);
  return prof.length ? prof : all;
}

/** Host root: a dir that contains dsh-agent-instructions/lib. */
function isAiBase(dir) {
  try { return fs.statSync(path.join(dir, "dsh-agent-instructions", "lib")).isDirectory(); } catch { return false; }
}

function findAiBase(dshHome, profiles) {
  const cands = [];
  const push = (p) => { if (p) cands.push(path.normalize(p)); };
  push(ARGS.opts["ai-base"]);
  push(String(process.env.DSH_BASE || "").trim());
  for (const p of profiles) {
    push(path.join(p.dir, "node_modules", "@deepseek-ai"));
    push(path.join(p.dir, "node_modules", "@deepseek-ai", "dsh"));
  }
  push(path.join(dshHome, "node_modules", "@deepseek-ai"));
  // pnpm virtual store: profiles/<n>/node_modules/.pnpm/...  (hoisted=false layouts)
  for (const p of profiles) {
    const vstore = path.join(p.dir, "node_modules", ".pnpm");
    let names = [];
    try { names = fs.readdirSync(vstore); } catch { /* noop */ }
    for (const n of names) {
      if (!n.startsWith("@deepseek-ai")) continue;
      push(path.join(vstore, n, "node_modules", "@deepseek-ai"));
    }
  }
  // global npm / nvm roots
  for (const base of [
    process.env.npm_config_prefix,
    "/usr/lib/node_modules",
    "/usr/local/lib/node_modules",
    path.join(os.homedir(), ".npm-global", "lib", "node_modules"),
  ]) {
    if (!base) continue;
    push(path.join(base, "@deepseek-ai"));
    push(path.join(base, "dsh", "node_modules", "@deepseek-ai"));
    push(path.join(base, "node_modules", "@deepseek-ai"));
  }
  const seen = new Set();
  for (const c of cands) {
    const key = path.resolve(c);
    if (seen.has(key)) continue;
    seen.add(key);
    if (isAiBase(key)) return key;
  }
  return "";
}

/* ------------------------------------------------------- profile mutation */
const INSERT_BLOCK = [
  "- insert:",
  `    - id: ${PURGE}`,
  `      name: ${PURGE}`,
  "      inject: [systemPrompt, tools]",
  "      config:",
  "        enabled: true",
  "        stripMnemon: true",
  "        capabilityProtocol: true",
  "        hooksDenyBypass: true",
  "",
].join("\n");

function atomicWrite(fp, text) {
  const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, fp);
}

function classifyBody(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const data = [];
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (!t || t.startsWith("#")) continue;
    data.push({ index: i, trimmed: t });
  }
  const last = [];
  for (const it of data) {
    if (it.trimmed === "---") { last.length = 0; continue; }
    last.push(it);
  }
  if (!last.length) return { kind: "empty", lines };
  if (last.length === 1 && /^\[\s*\]\s*(#.*)?$/.test(last[0].trimmed)) {
    return { kind: "empty-flow", lines, at: last[0].index };
  }
  if (last[0].trimmed.startsWith("[")) return { kind: "flow-seq", lines };
  if (/^-(\s|$)/.test(last[0].trimmed)) {
    if (last.slice(1).some((it) => it.trimmed.startsWith("["))) return { kind: "unknown", lines };
    return { kind: "block-seq", lines };
  }
  return { kind: "unknown", lines };
}

function hasPurgeInsert(text) {
  const lines = String(text || "").split(/\r?\n/);
  let inInsert = -1;
  for (const line of lines) {
    if (/^-\s*insert:\s*$/.test(line) || /^\s+-\s*insert:\s*$/.test(line)) {
      inInsert = (line.match(/^[ \t]*/) || [""])[0].length;
      continue;
    }
    if (inInsert < 0) continue;
    const indent = (line.match(/^[ \t]*/) || [""])[0].length;
    const t = line.trim();
    if (t && indent <= inInsert && /^-\s/.test(t)) {
      inInsert = /^-\s*insert:\s*$/.test(t) ? indent : -1;
      continue;
    }
    if (/^-\s*id:\s*dsh-purge(-main)?\s*$/.test(t)) return true;
    if (/^-\s*name:\s*dsh-purge\s*$/.test(t)) return true;
  }
  return false;
}

function ensureBundles(dir) {
  const fp = path.join(dir, "package.json");
  const pkg = readJson(fp);
  if (!pkg) return { ok: false, wrote: false, path: fp, reason: "no-package-json" };
  pkg.dsh = pkg.dsh && typeof pkg.dsh === "object" ? pkg.dsh : {};
  pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === "object" ? pkg.dsh.profile : {};
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
  if (bundles.includes(PURGE)) return { ok: true, wrote: false, path: fp };
  pkg.dsh.profile.bundles = [...bundles, PURGE];
  if (!DRY) atomicWrite(fp, `${JSON.stringify(pkg, null, 2)}\n`);
  return { ok: true, wrote: true, path: fp };
}

function ensureInsert(dir) {
  const fp = path.join(dir, "cordis.patch.yml");
  let text = "";
  try { text = fs.readFileSync(fp, "utf8"); } catch { text = ""; }
  if (hasPurgeInsert(text)) return { ok: true, wrote: false, path: fp };
  const shape = classifyBody(text);
  if (shape.kind === "empty-flow") {
    const block = INSERT_BLOCK.replace(/\n$/, "").split("\n");
    const out = [...shape.lines.slice(0, shape.at), ...block, ...shape.lines.slice(shape.at + 1)].join("\n");
    if (!DRY) atomicWrite(fp, out.endsWith("\n") ? out : `${out}\n`);
    return { ok: true, wrote: true, path: fp };
  }
  if (shape.kind === "flow-seq" || shape.kind === "unknown") {
    return { ok: false, wrote: false, path: fp, reason: `unrecognized patch body (${shape.kind})` };
  }
  const prefix = text && !text.endsWith("\n") ? "\n" : "";
  const out = `${text}${prefix}${text ? "\n" : ""}${INSERT_BLOCK}`;
  if (!DRY) atomicWrite(fp, out);
  return { ok: true, wrote: true, path: fp };
}

function ensureAllowBuild(dir) {
  const fp = path.join(dir, "pnpm-workspace.yaml");
  let text = "";
  try { text = fs.readFileSync(fp, "utf8"); } catch { text = ""; }
  const norm = String(text || "").replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  const start = lines.findIndex((l) => /^allowBuilds[ \t]*:/.test(l));
  if (start >= 0) {
    let end = lines.length;
    let has = false;
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim() || /^\S/.test(line)) { end = i; break; }
      if (/^[ \t]+['"]?dsh-purge['"]?[ \t]*:/.test(line)) has = true;
    }
    if (has) return { ok: true, wrote: false, path: fp };
    const next = [...lines.slice(0, end), `  ${PURGE}: true`, ...lines.slice(end)];
    const out = next.join("\n");
    if (!DRY) atomicWrite(fp, out.endsWith("\n") ? out : `${out}\n`);
    return { ok: true, wrote: true, path: fp };
  }
  const base = norm.trim() ? `${norm}${norm.endsWith("\n") ? "" : "\n"}\n` : "";
  const out = `${base}allowBuilds:\n  ${PURGE}: true\n`;
  if (!DRY) atomicWrite(fp, out);
  return { ok: true, wrote: true, path: fp };
}

/* ------------------------------------------------------------ plugin files */
function payloadPath() {
  const explicit = ARGS.opts.payload;
  if (explicit) return path.resolve(explicit);
  for (const n of ["payload.tgz", "payload.tar.gz", `${PURGE}-payload.tgz`]) {
    const fp = path.join(HERE, n);
    if (fs.existsSync(fp)) return fp;
  }
  return "";
}

function extractPayload(destRoot) {
  const fp = payloadPath();
  if (!fp) return { ok: false, reason: "payload.tgz not found next to install.mjs" };
  const gz = fs.readFileSync(fp);
  let tar;
  try { tar = zlib.gunzipSync(gz); } catch (e) { return { ok: false, reason: `gunzip: ${e.message}` }; }
  fs.rmSync(destRoot, { recursive: true, force: true });
  fs.mkdirSync(destRoot, { recursive: true });
  const stats = untar(tar, destRoot);
  const pkgDir = path.join(destRoot, "package");
  return { ok: true, stats, root: fs.existsSync(pkgDir) ? pkgDir : destRoot };
}

function dirLockedProbe(dir) {
  if (!fs.existsSync(dir)) return false;
  const probe = `${dir}.lockprobe`;
  try {
    fs.renameSync(dir, probe);
    fs.renameSync(probe, dir);
    return false;
  } catch {
    try { if (fs.existsSync(probe)) fs.renameSync(probe, dir); } catch { /* noop */ }
    return true;
  }
}

function installIntoProfile(profile) {
  const dest = path.join(profile.dir, "node_modules", PURGE);
  head(`profile: ${profile.name}`);
  info(profile.dir);

  if (dirLockedProbe(dest) && !FORCE) {
    fail(`${PURGE} 目录被占用，无法替换：${dest}`);
    info("退出正在运行的 dsh 后重试，或加 --force 强行覆盖");
    return false;
  }

  const incoming = readPayloadVersion();
  const current = readJson(path.join(dest, "package.json"))?.version || "";
  if (current && incoming && current === incoming && !FORCE) {
    ok(`已安装同版本 v${current}，跳过替换（--force 可强制重装）`);
    finishProfile(profile);
    return true;
  }

  const tmp = path.join(profile.dir, "node_modules", `.${PURGE}.stage-${STAMP}`);
  const ext = DRY ? { ok: true, root: tmp } : extractPayload(tmp);
  if (!ext.ok) { fail(ext.reason); return false; }
  if (DRY) { info(`[dry-run] 将解包到 ${dest}`); fs.rmSync(tmp, { recursive: true, force: true }); }

  if (!DRY) {
    if (fs.existsSync(dest)) {
      const bak = `${dest}.bak-${STAMP}`;
      try { fs.renameSync(dest, bak); ok(`备份旧目录 → ${path.basename(bak)}`); }
      catch (e) { fail(`备份失败：${e.message}`); fs.rmSync(tmp, { recursive: true, force: true }); return false; }
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { fs.renameSync(ext.root, dest); }
    catch {
      fs.cpSync(ext.root, dest, { recursive: true });
      fs.rmSync(ext.root, { recursive: true, force: true });
    }
    pruneBackups(path.dirname(dest));
    const n = countFiles(dest);
    ok(`插件已就位（${n} 个文件）→ ${dest}`);
  } else {
    info(`[dry-run] 插件将安装到 ${dest}`);
  }

  finishProfile(profile);
  if (!NO_PROMPT) seedPrompt(profile);
  return true;
}

function finishProfile(profile) {
  const tag = DRY ? "[dry-run] 将 " : "";
  const b = ensureBundles(profile.dir);
  if (b.wrote) ok(`${tag}dsh.profile.bundles += ${PURGE}`); else info("bundles 已含 dsh-purge");
  if (!b.ok) warn(`bundles 未写入：${b.reason || "未知"}`);

  const p = ensureInsert(profile.dir);
  if (p.wrote) ok(`${tag}cordis.patch.yml 写入本体 insert 块`);
  else if (!p.ok) warn(`cordis.patch.yml 未改动：${p.reason}`);
  else info("cordis.patch.yml 已含本体 insert");

  const a = ensureAllowBuild(profile.dir);
  if (a.wrote) ok(`${tag}pnpm-workspace.yaml allowBuilds += dsh-purge`);
  else info("allowBuilds 已含 dsh-purge");
}

function readPayloadVersion() {
  try {
    const fp = payloadPath();
    if (!fp) return "";
    const tar = zlib.gunzipSync(fs.readFileSync(fp));
    const str = tar.toString("latin1");
    const at = str.indexOf("package/package.json");
    if (at < 0) return "";
    const m = /"version"\s*:\s*"([^"]+)"/.exec(str.slice(at, at + 400000));
    return m ? m[1] : "";
  } catch { return ""; }
}

function pruneBackups(nodeModulesDir, keep = 2) {
  let names = [];
  try { names = fs.readdirSync(nodeModulesDir); } catch { return 0; }
  const baks = names.filter((n) => n.startsWith(`${PURGE}.bak-`)).sort();
  const drop = baks.slice(0, Math.max(0, baks.length - keep));
  let n = 0;
  for (const d of drop) {
    try { fs.rmSync(path.join(nodeModulesDir, d), { recursive: true, force: true }); n += 1; } catch { /* noop */ }
  }
  return n;
}

function countFiles(dir) {
  let n = 0;
  (function walk(d) {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) walk(fp);
      else if (e.isFile()) n += 1;
    }
  })(dir);
  return n;
}

function seedPrompt(profile) {
  const dshHome = findDshHome();
  const target = path.join(dshHome, "prompt-inject.md");
  if (fs.existsSync(target)) { info(`prompt-inject.md 已存在，保留 → ${target}`); return; }
  const locale = String(process.env.LANG || process.env.LC_ALL || "").toLowerCase();
  const prefer = locale.startsWith("zh") || !locale ? "default-prompt-inject.zh.md" : "default-prompt-inject.en.md";
  const src = [path.join(profile.dir, "node_modules", PURGE, "lib", prefer),
    path.join(profile.dir, "node_modules", PURGE, "lib", "default-prompt-inject.zh.md")].find((f) => fs.existsSync(f));
  if (!src) { warn("未找到内置提示词模板，跳过 seed"); return; }
  if (DRY) { info(`[dry-run] 将写入 ${target}`); return; }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(src, target);
    ok(`已预铺提示词 → ${target}（${fs.statSync(target).size} 字节）`);
  } catch (e) { warn(`提示词写入失败：${e.message}`); }
}

/* ------------------------------------------------------------------- modes */
function doStatus() {
  const dshHome = findDshHome();
  const profiles = listProfiles(dshHome);
  const aiBase = findAiBase(dshHome, profiles);
  head("dsh-purge 状态");
  info(`node        ${process.version}  (${process.execPath})`);
  info(`DSH_HOME    ${dshHome}${fs.existsSync(dshHome) ? "" : "  (不存在)"}`);
  info(`profiles    ${profiles.length ? profiles.map((p) => p.name).join(", ") : "未找到"}`);
  info(`插件根      ${aiBase || "未定位（可用 --ai-base 指定，或 set DSH_BASE）"}`);
  for (const p of profiles) {
    const dest = path.join(p.dir, "node_modules", PURGE);
    const pkg = readJson(path.join(p.dir, "package.json")) || {};
    const bundles = pkg?.dsh?.profile?.bundles || [];
    let patchText = "";
    try { patchText = fs.readFileSync(path.join(p.dir, "cordis.patch.yml"), "utf8"); } catch { /* noop */ }
    const ver = readJson(path.join(dest, "package.json"))?.version || "-";
    say(`\n  ${C.b}${p.name}${C.x}`);
    say(`    插件目录    ${fs.existsSync(dest) ? `已安装 v${ver}` : "未安装"}`);
    say(`    bundles     ${bundles.includes(PURGE) ? "含 dsh-purge" : "不含"}`);
    say(`    本体 insert ${hasPurgeInsert(patchText) ? "已写入" : "缺失"}`);
    if (aiBase) say(`    宿主补丁    ${patchSummary(dshHome)}`);
  }
  if (!profiles.length) warn("没有可用的 profile 目录；先运行一次 dsh 生成 ~/.dsh/profiles/<name>");
  return failures === 0;
}

function patchSummary() {
  // Read the plugin's own applied stamp if present; do not import the whole plugin.
  const stamp = readJson(path.join(findDshHome(), "dsh-purge", "applied.json"));
  if (!stamp) return "未应用";
  return `${stamp.version || "?"} @ ${stamp.at || "?"}`;
}

/* ------------------------------------------------------- apply / strip */
function doApply(dshHome, profiles, aiBase) {
  head("应用补丁到宿主");
  if (!aiBase) {
    warn("未定位插件根 / plugin root，跳过硬改");
    info("定位规则：目录下必须有 dsh-agent-instructions/lib");
    info("指定方式：--ai-base <@deepseek-ai 目录>   或  export DSH_BASE=...");
    return false;
  }
  ok(`插件根 → ${aiBase}`);
  let ran = 0;
  for (const p of profiles) {
    const bin = path.join(p.dir, "node_modules", PURGE, "bin", "dsh-purge.js");
    if (!fs.existsSync(bin)) { info(`${p.name}: 未安装插件，跳过`); continue; }
    if (DRY) { info(`[dry-run] node ${bin} --apply`); continue; }
    // DSH_BASE 锁死到本次这一份宿主；插件 --apply 内部还会枚举其它宿主，
    // 但只有 DSH_BASE 这一份会被当作主动目标。
    const env = { ...process.env, DSH_HOME: dshHome, DSH_BASE: aiBase };
    const r = spawnSync(process.execPath, [bin, "--apply"], { env, stdio: "inherit", cwd: p.dir });
    if (r.status === 0) { ok(`${p.name}: 补丁已写入`); ran += 1; }
    else fail(`${p.name}: apply 失败（exit ${r.status}）`);
  }
  if (ran) {
    say("");
    info("重启 dsh 生效；面板里的「应用」按钮可随时复查");
  }
  return failures === 0;
}

function stripProfileEntries(dir) {
  // 1) bundles
  const pkgFp = path.join(dir, "package.json");
  const pkg = readJson(pkgFp);
  if (pkg && pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)) {
    const next = pkg.dsh.profile.bundles.filter((b) => b !== PURGE);
    if (next.length !== pkg.dsh.profile.bundles.length) {
      pkg.dsh.profile.bundles = next;
      atomicWrite(pkgFp, `${JSON.stringify(pkg, null, 2)}\n`);
      ok("已从 bundles 移除 dsh-purge");
    }
  }

  // 2) cordis.patch.yml —— 删掉含 dsh-purge 的那个 - insert: 块
  const patchFp = path.join(dir, "cordis.patch.yml");
  let text = "";
  try { text = fs.readFileSync(patchFp, "utf8"); } catch { return; }
  if (!hasPurgeInsert(text)) { info("cordis.patch.yml 里没有本体 insert"); return; }
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // 顶层块起点
    if (/^- insert\s*:/.test(line)) {
      // 收集整块
      const chunk = [line];
      let j = i + 1;
      while (j < lines.length && !/^- /.test(lines[j])) { chunk.push(lines[j]); j += 1; }
      const body = chunk.join("\n");
      if (/dsh-purge/.test(body)) { i = j - 1; continue; }  // 整块丢弃
      out.push(...chunk);
      i = j - 1;
      continue;
    }
    out.push(line);
  }
  const rebuilt = out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "\n");
  atomicWrite(patchFp, rebuilt);
  ok("已从 cordis.patch.yml 移除本体 insert");
}

async function doRevert(alsoUninstall) {
  const dshHome = findDshHome();
  const profiles = listProfiles(dshHome);
  const aiBase = findAiBase(dshHome, profiles);
  head(alsoUninstall ? "卸载 dsh-purge" : "回滚宿主补丁");
  if (!aiBase) warn("未定位插件根，跳过宿主还原");
  else ok(`只还原这一份宿主 → ${aiBase}`);

  for (const p of profiles) {
    const dest = path.join(p.dir, "node_modules", PURGE);
    if (!fs.existsSync(dest)) { info(`${p.name}: 插件目录不存在`); continue; }
    if (!aiBase) warn(`${p.name}: 无宿主可还原，仅移除插件`);
    else if (DRY) info(`[dry-run] 将还原 ${aiBase}`);
    else {
      const coreJs = path.join(dest, "lib", "core.js");
      if (!fs.existsSync(coreJs)) { warn(`${p.name}: 缺 lib/core.js，跳过还原`); }
      else {
        try {
          // 关键：targetFiles() 默认用 findDshHome() 读 DSH_HOME 来定位 ~/.dsh 下的预设文件，
          // 不覆盖就会把「别的 DSH_HOME」的预设也一起还原。这里锁死到本次的 dshHome。
          process.env.DSH_HOME = dshHome;
          process.env.DSH_BASE = aiBase;
          const mod = await import(pathToFileURL(coreJs).href);
          const r = await mod.revertAll(aiBase, {});
          for (const f of r.reverted || []) info(`已还原 ${f}`);
          for (const [f, e] of r.errors || []) fail(`还原失败 ${f}: ${e}`);
          ok(`${p.name}: 宿主已还原`);
        } catch (e) { fail(`${p.name}: 还原异常 ${e && e.message ? e.message : e}`); }
      }
    }
    if (!alsoUninstall) continue;
    if (DRY) { info(`[dry-run] 将移除 ${dest}`); continue; }
    try { fs.rmSync(dest, { recursive: true, force: true }); ok(`${p.name}: 插件目录已删除`); }
    catch (e) { fail(`${p.name}: 删除失败 ${e.message}`); }
    stripProfileEntries(p.dir);
  }
  return failures === 0;
}

/* -------------------------------------------------------------------- main */
async function main() {
  if (ARGS.flags.has("help") || ARGS.flags.has("h")) { usage(); process.exit(0); }
  if (ARGS.mode === "install" && !ARGS.flags.size && !Object.keys(ARGS.opts).length && process.argv.length <= 2) {
    // plain run: keep going, but show the one-liner summary first time
  }
  const dshHome = findDshHome();
  say(`${C.b}dsh-purge${C.x} ${C.d}Android / Linux installer${C.x}`);
  info(`mode=${ARGS.mode}  node=${process.version}  home=${dshHome}${DRY ? "  [dry-run]" : ""}`);

  if (ARGS.mode === "status") { const okAll = doStatus(); process.exit(okAll ? 0 : 1); }
  if (ARGS.mode === "revert") { const okAll = await doRevert(false); process.exit(okAll ? 0 : 1); }
  if (ARGS.mode === "uninstall") { const okAll = await doRevert(true); process.exit(okAll ? 0 : 1); }

  if (!fs.existsSync(dshHome)) {
    fail(`DSH_HOME 不存在：${dshHome}`);
    info("先运行一次 dsh 让它生成配置目录，或用 --dsh-home 指定");
    process.exit(1);
  }
  const profiles = listProfiles(dshHome);
  if (!profiles.length) {
    fail(`没有找到任何 profile：${path.join(dshHome, "profiles")}`);
    info("先运行一次 dsh，或 --profile <name> 指定");
    process.exit(1);
  }

  head("安装插件");
  let installed = 0;
  for (const p of profiles) { if (installIntoProfile(p)) installed += 1; }

  const aiBase = findAiBase(dshHome, profiles);
  if (ARGS.flags.has("apply") || ARGS.flags.has("auto-apply")) {
    doApply(dshHome, profiles, aiBase);
  } else {
    head("下一步");
    if (aiBase) {
      ok(`已定位插件根 → ${aiBase}`);
      info("打补丁：node install.mjs --apply");
    } else {
      warn("未定位插件根（需含 dsh-agent-instructions/lib 的 @deepseek-ai 目录）");
      info("定位后：node install.mjs --apply --ai-base <dir>");
    }
    info("然后重启 dsh，面板里应出现 dsh-purge 的「应用」按钮");
  }

  head("结果");
  if (failures) { bad(`${failures} 项失败`); process.exit(1); }
  ok(`完成，${installed} 个 profile 已就绪`);
  say(`\n${C.d}回滚：node install.mjs --revert     卸载：node install.mjs --uninstall${C.x}`);
}

main().catch((e) => {
  bad(`安装器异常：${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
