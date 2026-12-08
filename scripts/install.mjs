#!/usr/bin/env node
/**
 * Install/remove Exekielx extensions for the native pi CLI.
 *
 * Pi packages are declared in ~/.pi/agent/settings.json under
 * `packages`. A local directory is registered as a `link:` style
 * entry so `git pull` updates apply after a pi restart.
 *
 * Usage:
 *   node scripts/install.mjs           install (default)
 *   node scripts/install.mjs --remove  remove
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";

const here = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const agentDir = path.join(os.homedir(), ".pi", "agent");
const settingsPath = path.join(agentDir, "settings.json");
const PACKAGE_KEY = "exekielx";

const remove = process.argv.includes("--remove");

function readSettings() {
	try {
		return JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
	} catch {
		return {};
	}
}

function writeSettings(settings) {
	fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
	fs.writeFileSync(settingsPath, JSON.stringify(settings, null, "\t") + "\n", "utf-8");
}

function main() {
	const settings = readSettings();
	const packages = Array.isArray(settings.packages) ? settings.packages : [];

	const without = packages.filter(
		(entry) =>
			!(
				typeof entry === "string" &&
				(entry.includes("/Exekielx") || entry.includes("/exekielx"))
			),
	);

	if (remove) {
		if (without.length === packages.length) {
			console.log("Exekielx 未安装，无需卸载。");
			return;
		}
		settings.packages = without;
		writeSettings(settings);
		console.log(`已从 ${settingsPath} 移除 Exekielx。重启 pi 即生效。`);
		return;
	}

	// Install: verify the entry point exists, then register the directory.
	// Pi local sources are plain paths (no "link:" prefix — that is dsh's format);
	// a directory follows normal package discovery rules and loads without copying.
	const entry = path.join(here, "extensions", "index.ts");
	if (!fs.existsSync(entry)) {
		console.error(`错误：找不到入口 ${entry}`);
		process.exit(1);
	}

	settings.packages = [...without, here];
	writeSettings(settings);
	console.log(`已安装 Exekielx -> ${settingsPath}`);
	console.log(`  包目录: ${here}`);
	console.log("重启 pi 后生效。可用 /tools 查看新工具，/reload 热重载。");
}

main();
