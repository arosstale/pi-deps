/**
 * pi-deps — dependency health scanner.
 * /deps                  → full dependency report
 * /deps tree             → dependency tree (top 2 levels)
 * /deps outdated         → outdated packages
 * /deps heavy            → heaviest packages by install size
 * /deps why <pkg>        → why is this package installed?
 * /deps licenses         → license audit
 * /deps dupes            → find duplicate packages
 *
 * Kelsey: "If you can't explain why a dependency is there, remove it."
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, join } from "node:path";

const RST = "\x1b[0m", B = "\x1b[1m", D = "\x1b[2m";
const GREEN = "\x1b[32m", YELLOW = "\x1b[33m", RED = "\x1b[31m", CYAN = "\x1b[36m", MAGENTA = "\x1b[35m";

function section(t: string): string { return `\n${B}${CYAN}── ${t} ──${RST}`; }

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function dirSize(dir: string): number {
  let total = 0;
  try {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, f.name);
      if (f.isDirectory()) total += dirSize(p);
      else try { total += statSync(p).size; } catch {}
    }
  } catch {}
  return total;
}

function getOutdated(): Record<string, { current: string; wanted: string; latest: string }> {
  try {
    const out = execSync("npm outdated --json 2>/dev/null", { encoding: "utf-8", timeout: 30000 });
    return JSON.parse(out || "{}");
  } catch (e: any) {
    try { return JSON.parse(e.stdout || "{}"); } catch { return {}; }
  }
}

function getTree(depth = 1): string {
  try { return execSync(`npm ls --depth=${depth} 2>/dev/null`, { encoding: "utf-8", timeout: 15000 }).trim(); }
  catch (e: any) { return e.stdout?.trim() || ""; }
}

function getHeaviest(nmDir: string, top = 15): { name: string; size: number }[] {
  if (!existsSync(nmDir)) return [];
  const results: { name: string; size: number }[] = [];
  try {
    for (const entry of readdirSync(nmDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const name = entry.name;
      if (name.startsWith(".")) continue;
      if (name.startsWith("@")) {
        // Scoped packages
        const scopeDir = join(nmDir, name);
        for (const sub of readdirSync(scopeDir, { withFileTypes: true })) {
          if (sub.isDirectory()) {
            const size = dirSize(join(scopeDir, sub.name));
            results.push({ name: `${name}/${sub.name}`, size });
          }
        }
      } else {
        const size = dirSize(join(nmDir, name));
        results.push({ name, size });
      }
    }
  } catch {}
  return results.sort((a, b) => b.size - a.size).slice(0, top);
}

function getLicenses(): { name: string; license: string; risky: boolean }[] {
  const nmDir = resolve("node_modules");
  if (!existsSync(nmDir)) return [];
  const results: { name: string; license: string; risky: boolean }[] = [];
  const riskyLicenses = ["GPL", "AGPL", "SSPL", "EUPL", "CPAL", "OSL"];

  function scan(dir: string, prefix = "") {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const name = entry.name;
        if (name.startsWith(".")) continue;
        if (name.startsWith("@")) {
          scan(join(dir, name), name + "/");
          continue;
        }
        const pkgPath = join(dir, name, "package.json");
        if (existsSync(pkgPath)) {
          try {
            const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
            const lic = pkg.license || pkg.licenses?.[0]?.type || "UNKNOWN";
            const risky = riskyLicenses.some(r => lic.toUpperCase().includes(r));
            results.push({ name: prefix + name, license: lic, risky });
          } catch {}
        }
      }
    } catch {}
  }
  scan(nmDir);
  return results;
}

function findDupes(): Record<string, string[]> {
  try {
    const out = execSync("npm ls --all --json 2>/dev/null", { encoding: "utf-8", timeout: 30000 });
    const tree = JSON.parse(out || "{}");
    const versions = new Map<string, Set<string>>();

    function walk(deps: any) {
      if (!deps) return;
      for (const [name, info] of Object.entries(deps)) {
        const i = info as any;
        if (i.version) {
          if (!versions.has(name)) versions.set(name, new Set());
          versions.get(name)!.add(i.version);
        }
        if (i.dependencies) walk(i.dependencies);
      }
    }
    walk(tree.dependencies);

    const dupes: Record<string, string[]> = {};
    for (const [name, vers] of versions) {
      if (vers.size > 1) dupes[name] = [...vers].sort();
    }
    return dupes;
  } catch { return {}; }
}

export default function piDeps(pi: ExtensionAPI) {
  pi.registerCommand("deps", {
    description: "Dependency health. /deps [tree|outdated|heavy|why <pkg>|licenses|dupes]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/);
      const sub = parts[0]?.toLowerCase() || "report";
      const pkgPath = resolve("package.json");

      if (!existsSync(pkgPath) && sub !== "help") {
        ctx.ui.notify("No package.json in current directory.", "error"); return;
      }

      switch (sub) {
        case "tree": {
          const depth = parseInt(parts[1]) || 1;
          ctx.ui.notify(`${section("Dependency Tree")} ${D}(depth ${depth})${RST}\n${getTree(depth)}`, "info");
          break;
        }
        case "outdated": {
          const outdated = getOutdated();
          const entries = Object.entries(outdated);
          if (entries.length === 0) { ctx.ui.notify(`${GREEN}✓ All dependencies up to date!${RST}`, "info"); break; }
          let out = section("Outdated Packages") + "\n";
          for (const [name, info] of entries) {
            const isMajor = info.current.split(".")[0] !== info.latest.split(".")[0];
            const color = isMajor ? RED : YELLOW;
            out += `  ${CYAN}${name.padEnd(30)}${RST} ${info.current.padEnd(10)} → ${color}${info.latest}${RST}${isMajor ? ` ${RED}${B}MAJOR${RST}` : ""}\n`;
          }
          ctx.ui.notify(out, "info");
          break;
        }
        case "heavy": {
          const nmDir = resolve("node_modules");
          const heavy = getHeaviest(nmDir);
          if (heavy.length === 0) { ctx.ui.notify("No node_modules found.", "info"); break; }
          let out = section("Heaviest Packages") + "\n";
          const totalSize = heavy.reduce((a, b) => a + b.size, 0);
          for (const h of heavy) {
            const pct = ((h.size / totalSize) * 100).toFixed(1);
            const bar = "█".repeat(Math.max(1, (h.size / heavy[0].size * 20) | 0));
            const color = h.size > 5 * 1024 * 1024 ? RED : h.size > 1024 * 1024 ? YELLOW : GREEN;
            out += `  ${CYAN}${h.name.padEnd(30)}${RST} ${color}${formatSize(h.size).padStart(8)}${RST} ${D}${bar}${RST} ${D}${pct}%${RST}\n`;
          }
          out += `\n  ${D}Total (top ${heavy.length}): ${formatSize(totalSize)}${RST}`;
          ctx.ui.notify(out, "info");
          break;
        }
        case "why": {
          const pkg = parts[1];
          if (!pkg) { ctx.ui.notify("Usage: /deps why <package-name>", "info"); break; }
          try {
            const out = execSync(`npm why ${pkg} 2>&1`, { encoding: "utf-8", timeout: 15000 }).trim();
            ctx.ui.notify(`${section(`Why ${pkg}?`)}\n${out || "Not found in dependency tree."}`, "info");
          } catch (e: any) { ctx.ui.notify(`${pkg}: not found in dependency tree`, "info"); }
          break;
        }
        case "licenses": case "license": {
          const lics = getLicenses();
          const risky = lics.filter(l => l.risky);
          const unknown = lics.filter(l => l.license === "UNKNOWN");
          let out = section("License Audit") + `\n  ${D}${lics.length} packages scanned${RST}\n`;
          if (risky.length > 0) {
            out += `\n  ${RED}${B}⚠ Copyleft licenses (${risky.length}):${RST}\n`;
            for (const r of risky) out += `    ${RED}${r.name}${RST}: ${r.license}\n`;
          }
          if (unknown.length > 0) {
            out += `\n  ${YELLOW}Unknown licenses (${unknown.length}):${RST}\n`;
            for (const u of unknown.slice(0, 10)) out += `    ${u.name}\n`;
            if (unknown.length > 10) out += `    ${D}... ${unknown.length - 10} more${RST}\n`;
          }
          if (risky.length === 0 && unknown.length === 0) out += `\n  ${GREEN}✓ All clean — MIT/Apache/ISC/BSD${RST}`;
          ctx.ui.notify(out, "info");
          break;
        }
        case "dupes": case "duplicates": {
          const dupes = findDupes();
          const entries = Object.entries(dupes);
          if (entries.length === 0) { ctx.ui.notify(`${GREEN}✓ No duplicate packages${RST}`, "info"); break; }
          let out = section("Duplicate Packages") + `\n  ${YELLOW}${entries.length} packages with multiple versions:${RST}\n\n`;
          for (const [name, versions] of entries.sort((a, b) => b[1].length - a[1].length).slice(0, 20)) {
            out += `  ${CYAN}${name}${RST}: ${versions.join(", ")}\n`;
          }
          ctx.ui.notify(out, "info");
          break;
        }
        default: {
          // Full report
          const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
          const deps = Object.keys(pkg.dependencies || {}).length;
          const devDeps = Object.keys(pkg.devDependencies || {}).length;
          const outdated = getOutdated();
          const heavy = getHeaviest(resolve("node_modules"), 5);
          const dupes = findDupes();
          const lics = getLicenses();
          const risky = lics.filter(l => l.risky);

          let out = `${B}${CYAN}📦 Dependency Health Report${RST}\n`;
          out += `  ${D}${pkg.name || "unnamed"}@${pkg.version || "0.0.0"}${RST}\n`;
          out += `  Deps: ${B}${deps}${RST}  DevDeps: ${B}${devDeps}${RST}  Total: ${B}${deps + devDeps}${RST}\n`;
          out += `  Outdated: ${Object.keys(outdated).length > 0 ? `${YELLOW}${B}${Object.keys(outdated).length}${RST}` : `${GREEN}0${RST}`}`;
          out += `  Dupes: ${Object.keys(dupes).length > 0 ? `${YELLOW}${Object.keys(dupes).length}${RST}` : `${GREEN}0${RST}`}`;
          out += `  Risky licenses: ${risky.length > 0 ? `${RED}${risky.length}${RST}` : `${GREEN}0${RST}`}\n`;
          if (heavy.length > 0) {
            out += `\n  ${D}Heaviest:${RST}\n`;
            for (const h of heavy) out += `    ${CYAN}${h.name}${RST}: ${formatSize(h.size)}\n`;
          }
          out += `\n  ${D}Run /deps outdated|heavy|licenses|dupes|tree for details${RST}`;
          ctx.ui.notify(out, "info");
        }
      }
    },
  });
}
