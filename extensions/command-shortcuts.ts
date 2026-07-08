/**
 * command-shortcuts — bind keyboard shortcuts to any extension slash command.
 *
 * pi's built-in keybindings.json can only remap built-in actions; it cannot
 * bind a key to an extension slash command (e.g. /voice). This extension fills
 * that gap generically, driven by a JSON config.
 *
 * Config: ~/.pi/agent/command-shortcuts.json
 *
 *   {
 *     "ctrl+r": "voice",
 *     "ctrl+g": { "command": "voice", "from": "@juicesharp/rpiv-voice", "args": "" }
 *   }
 *
 * Each entry maps a key to a command. The value is either:
 *   - a string  -> the command name (owning extension is auto-discovered)
 *   - an object -> { command, from?, args? }
 *       command: command name to run (no leading slash)
 *       from?:   package name (e.g. "@scope/pkg") or module path that registers
 *                the command. When omitted, all installed extensions are scanned.
 *       args?:   default argument string passed to the command (default "").
 *
 * How it runs a command:
 *   Extension command handlers are private to pi. We re-run the owning
 *   extension's factory with a Proxy of the real `pi` that captures
 *   registerCommand() handlers and no-ops the other register* / on() calls (so
 *   nothing is double-registered). Action methods (sendMessage, ...) forward to
 *   the real `pi`, so a captured handler behaves like the real command.
 *
 * Caveat: shortcut handlers receive an ExtensionContext, not the richer
 * ExtensionCommandContext. Commands that need command-only methods (newSession,
 * waitForIdle, fork, ...) may not work from a shortcut. See pi issue #4422.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

type CommandHandler = (args: string, ctx: unknown) => unknown;

interface BindingSpec {
	command: string;
	from?: string;
	args?: string;
}

// ── Paths (resolved lazily; getAgentDir() honours PI_AGENT_DIR overrides) ────
const nodeModulesDir = () => join(getAgentDir(), "npm", "node_modules");
const settingsPath = () => join(getAgentDir(), "settings.json");
const configPath = () => join(getAgentDir(), "command-shortcuts.json");

const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf-8"));

// ── Config loading ───────────────────────────────────────────────────────────
function loadConfig(): Record<string, BindingSpec> {
	const path = configPath();
	if (!existsSync(path)) return {};
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf-8"));
	} catch (e) {
		throw new Error(`invalid JSON in ${path}: ${String(e)}`);
	}
	if (!raw || typeof raw !== "object") return {};
	const out: Record<string, BindingSpec> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof value === "string") {
			out[key] = { command: value };
		} else if (value && typeof value === "object" && typeof (value as BindingSpec).command === "string") {
			out[key] = value as BindingSpec;
		}
	}
	return out;
}

// ── Module discovery ─────────────────────────────────────────────────────────
/** Resolve a settings "packages" entry (or a `from` value) to a package dir. */
function resolvePackageDir(entry: string): string {
	// git:host/owner/repo -> cloned under <agentDir>/git/host/owner/repo.
	if (entry.startsWith("git:")) {
		return join(getAgentDir(), "git", entry.slice(4));
	}
	const name = entry.startsWith("npm:") ? entry.slice(4) : entry;
	// Bare package name (possibly scoped) -> installed under npm/node_modules.
	if (!name.includes("/") || name.startsWith("@")) {
		const candidate = join(nodeModulesDir(), name);
		if (existsSync(join(candidate, "package.json"))) return candidate;
	}
	// Otherwise treat as a path relative to the agent dir (e.g. local-extensions/foo).
	return isAbsolute(name) ? name : resolve(getAgentDir(), name);
}

/** Resolve a base path to an actual module file (dir -> index, add extension). */
function resolveModuleFile(base: string): string | undefined {
	const candidates = [
		base,
		`${base}.ts`,
		`${base}.js`,
		`${base}.mjs`,
		join(base, "index.ts"),
		join(base, "index.js"),
		join(base, "index.mjs"),
	];
	return candidates.find((c) => existsSync(c) && /\.(ts|js|mjs|cjs)$/.test(c));
}

/** Extension entry files declared by a package's package.json "pi.extensions". */
function packageExtensionFiles(pkgDir: string): string[] {
	const pkgJsonPath = join(pkgDir, "package.json");
	if (!existsSync(pkgJsonPath)) return [];
	const entries = readJson(pkgJsonPath)?.pi?.extensions;
	if (!Array.isArray(entries)) return [];
	return entries
		.map((e: string) => resolveModuleFile(resolve(pkgDir, e)))
		.filter((p): p is string => Boolean(p));
}

/** Candidate module paths to search for a given binding. */
function candidateModules(spec: BindingSpec): string[] {
	if (spec.from) {
		// Direct module path?
		if (spec.from.includes("/") && /\.(ts|js|mjs|cjs)$/.test(spec.from)) {
			const p = isAbsolute(spec.from) ? spec.from : resolve(getAgentDir(), spec.from);
			return existsSync(p) ? [p] : [];
		}
		return packageExtensionFiles(resolvePackageDir(spec.from));
	}
	// Auto-scan: every package listed in settings.json.
	const path = settingsPath();
	if (!existsSync(path)) return [];
	const packages = readJson(path)?.packages;
	if (!Array.isArray(packages)) return [];
	const files: string[] = [];
	for (const entry of packages) {
		if (typeof entry !== "string") continue;
		if (entry.includes("pi-command-shortcuts")) continue; // skip self (any install form)
		files.push(...packageExtensionFiles(resolvePackageDir(entry)));
	}
	return files;
}

// ── Handler capture ──────────────────────────────────────────────────────────
/**
 * A Proxy over the real `pi` that captures registerCommand() handlers and
 * no-ops registration side effects, while forwarding everything else.
 */
function makeCaptureProxy(realPi: ExtensionAPI, captured: Map<string, CommandHandler>): ExtensionAPI {
	const noop = () => {};
	const overrides: Record<string, unknown> = {
		registerCommand: (name: string, options: { handler: CommandHandler }) => {
			if (options && typeof options.handler === "function") captured.set(name, options.handler);
		},
		registerShortcut: noop,
		registerTool: noop,
		registerFlag: noop,
		registerMessageRenderer: noop,
		on: noop,
	};
	return new Proxy(realPi, {
		get(target, prop, receiver) {
			if (typeof prop === "string" && prop in overrides) return overrides[prop];
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as ExtensionAPI;
}

const handlerCache = new Map<string, CommandHandler>();

async function resolveHandler(realPi: ExtensionAPI, spec: BindingSpec): Promise<CommandHandler | undefined> {
	const cacheKey = `${spec.from ?? "*"}::${spec.command}`;
	const cached = handlerCache.get(cacheKey);
	if (cached) return cached;

	for (const modPath of candidateModules(spec)) {
		let factory: unknown;
		try {
			const mod = await import(pathToFileURL(modPath).href);
			factory = (mod as { default?: unknown }).default;
		} catch {
			continue; // unreadable module — skip
		}
		if (typeof factory !== "function") continue;

		const captured = new Map<string, CommandHandler>();
		try {
			(factory as (pi: ExtensionAPI) => void)(makeCaptureProxy(realPi, captured));
		} catch {
			// Factory threw during re-run; still keep whatever it captured first.
		}
		const handler = captured.get(spec.command);
		if (handler) {
			handlerCache.set(cacheKey, handler);
			return handler;
		}
	}
	return undefined;
}

// ── Entry point ────────────────────────────────────────────────────────────
export default function commandShortcuts(pi: ExtensionAPI): void {
	let config: Record<string, BindingSpec>;
	try {
		config = loadConfig();
	} catch (e) {
		// Surface config errors once at session start, then bail.
		pi.on("session_start", async (_event, ctx) => {
			ctx.ui.notify(`command-shortcuts: ${String(e)}`, "error");
		});
		return;
	}

	for (const [key, spec] of Object.entries(config)) {
		pi.registerShortcut(key, {
			description: `Run /${spec.command}`,
			handler: async (ctx: ExtensionContext) => {
				const handler = await resolveHandler(pi, spec);
				if (!handler) {
					ctx.ui.notify(
						`command-shortcuts: command "/${spec.command}" not found` +
							(spec.from ? ` in "${spec.from}"` : ""),
						"error",
					);
					return;
				}
				try {
					await handler(spec.args ?? "", ctx);
				} catch (e) {
					ctx.ui.notify(`command-shortcuts: /${spec.command} failed — ${String(e)}`, "error");
				}
			},
		});
	}
}
