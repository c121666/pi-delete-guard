/**
 * delete-guard — 把删除变成"进回收站"，并拒绝会丢内容的 git 操作
 *
 * 设计取向（与 tongchou 的「删除可恢复」一致）：
 *   - 不限制其他权限：push、部署、联网、装依赖都不拦。
 *   - 删除不真删：模型侧一律改用 `trash` 工具，移到 ~/.pi/agent/trash/<时间戳>/，
 *     保留原绝对路径结构，可随时搬回。临时目录和构建产物按白名单照常真删。
 *   - 会丢内容的 git 操作直接拒绝（clean / reset --hard / checkout -- <路径> / restore /
 *     stash drop|clear / branch -D / 强推 / 删远程分支 / worktree remove -f）。
 *   - 所有人、所有模式一致：无 UI（-p / json）也照常拦截，不弹窗。
 *
 * 已知缺口：脚本内部（python/node）的删除和 `bash -c` 之外的逃逸方式拦不住，
 * 只能靠日志事后审计。要真边界得靠容器或独立系统账户。
 *
 * 配置：~/.pi/agent/delete-guard.json（可缺省，字段见 DEFAULT_CONFIG）
 */

import {
	appendFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

// ---------------------------------------------------------------- 配置

interface Config {
	trashDir: string;
	retentionDays: number;
	backupWriteOverwrite: boolean;
	maxBackupBytes: number;
	logFile: string;
	notifyOnStart: boolean;
	allowPatterns: string[];
	logMv: boolean;
}

const DEFAULT_CONFIG: Config = {
	trashDir: join(AGENT_DIR, "trash"),
	retentionDays: 14,
	backupWriteOverwrite: true,
	maxBackupBytes: 2 * 1024 * 1024,
	logFile: join(AGENT_DIR, "delete-guard.log"),
	notifyOnStart: true,
	// 命中这些模式的目标照常真删。按规范化后的绝对路径匹配，`**` 跨目录、`*` 不跨。
	allowPatterns: [
		"**/node_modules",
		"**/node_modules/**",
		"**/dist/**",
		"**/.cache/**",
		"**/__pycache__/**",
		"**/*.log",
		"**/*.tmp",
		"/tmp/**",
		"/private/tmp/**",
		"/var/folders/**",
		"**/AppData/Local/Temp/**",
	],
	logMv: true,
};

function expandHome(raw: string): string {
	if (raw === "~") return homedir();
	if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
	return raw;
}

function loadConfig(): Config {
	const file = join(AGENT_DIR, "delete-guard.json");
	let overrides: Partial<Config> = {};
	try {
		overrides = JSON.parse(readFileSync(file, "utf8")) as Partial<Config>;
	} catch {
		// 没有配置文件就用默认值
	}
	const cfg: Config = { ...DEFAULT_CONFIG, ...overrides };
	cfg.trashDir = resolve(expandHome(cfg.trashDir));
	cfg.logFile = resolve(expandHome(cfg.logFile));
	cfg.allowPatterns = Array.isArray(cfg.allowPatterns) ? cfg.allowPatterns : DEFAULT_CONFIG.allowPatterns;
	return cfg;
}

const cfg = loadConfig();

function globToRegExp(pattern: string): RegExp {
	const norm = pattern.replace(/\\/g, "/");
	let re = "";
	for (let i = 0; i < norm.length; i++) {
		const ch = norm[i];
		if (ch === "*") {
			if (norm[i + 1] === "*") {
				i++;
				if (norm[i + 1] === "/") {
					i++;
					re += "(?:.*/)?";
				} else {
					re += ".*";
				}
			} else {
				re += "[^/]*";
			}
			continue;
		}
		if (ch === "?") {
			re += "[^/]";
			continue;
		}
		if ("+^$.()[]{}|\\".includes(ch)) re += `\\${ch}`;
		else re += ch;
	}
	return new RegExp(`^${re}$`, process.platform === "win32" ? "i" : "");
}

const allowRegexps = cfg.allowPatterns.map(globToRegExp);

// ---------------------------------------------------------------- 小工具

function posixPath(abs: string): string {
	return abs.replace(/\\/g, "/").replace(/\/+/g, "/");
}

function isInside(child: string, parent: string): boolean {
	const c = posixPath(child).toLowerCase();
	const p = posixPath(parent).toLowerCase().replace(/\/$/, "");
	return c === p || c.startsWith(`${p}/`);
}

function stamp(): string {
	return new Date().toISOString().slice(0, 19).replace(/:/g, "-");
}

function log(entry: Record<string, unknown>): void {
	try {
		mkdirSync(dirname(cfg.logFile), { recursive: true });
		appendFileSync(
			cfg.logFile,
			`${JSON.stringify({ ts: new Date().toISOString(), session: process.env.PI_SESSION_ID ?? null, ...entry })}\n`,
		);
	} catch {
		// 日志失败不影响拦截
	}
}

function expandPath(raw: string, cwd: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return resolve(cwd, "");
	return resolve(cwd, trimmed === "~" ? homedir() : trimmed.replace(/^~(?=[\\/])/, homedir()));
}

function isAllowedTarget(abs: string): boolean {
	const p = posixPath(abs);
	return allowRegexps.some((re) => re.test(p) || re.test(`${p}/`));
}

// ---------------------------------------------------------------- 命令切分

/** 按 && || ; | 换行 切段，并把 $(...) 和反引号里的内容也当作命令看待。 */
function splitSegments(command: string): string[] {
	const rawSegments: string[] = [];
	let cur = "";
	let quote: string | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote) {
			cur += ch;
			if (ch === quote && command[i - 1] !== "\\") quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === "\\") {
			cur += ch + (command[++i] ?? "");
			continue;
		}
		if ((ch === "&" || ch === "|") && command[i + 1] === ch) {
			rawSegments.push(cur);
			cur = "";
			i++;
			continue;
		}
		if (ch === "|" || ch === ";" || ch === "\n") {
			rawSegments.push(cur);
			cur = "";
			continue;
		}
		cur += ch;
	}
	rawSegments.push(cur);

	const out: string[] = [];
	for (const seg of rawSegments) {
		if (seg.trim()) out.push(seg.trim());
		for (const m of seg.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) {
			const inner = m[1] ?? m[2] ?? "";
			if (inner.trim()) out.push(inner.trim());
		}
	}
	return out;
}

function tokenize(segment: string): string[] {
	const out: string[] = [];
	let cur = "";
	let started = false;
	let quote: string | null = null;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
		if (quote) {
			if (ch === quote) {
				quote = null;
				continue;
			}
			if (quote === '"' && ch === "\\") {
				cur += segment[++i] ?? "";
				continue;
			}
			cur += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			started = true;
			continue;
		}
		if (ch === "\\") {
			cur += segment[++i] ?? "";
			started = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (started || cur) {
				out.push(cur);
				cur = "";
				started = false;
			}
			continue;
		}
		cur += ch;
	}
	if (started || cur) out.push(cur);
	return out;
}

// ---------------------------------------------------------------- 识别

interface Hit {
	kind: "delete" | "git";
	reason: string;
	targets: string[];
	/** 命令形态简单（单段、单命令、无通配符和变量），可以安全地由扩展自己执行 */
	simple: boolean;
}

const DELETE_BINS = new Set([
	"rm", "rmdir", "unlink", "shred", "truncate", "srm",
	"del", "erase", "rd",
	"remove-item", "ri",
]);

const GIT_GLOBAL_WITH_ARG = new Set([
	"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env",
]);

const SHELL_METACHARS = /[*?[$`~]/;
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);

function stripWrappers(tokens: string[]): string[] {
	let rest = [...tokens];
	for (;;) {
		const head = rest[0];
		if (!head) return rest;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
			rest.shift();
			continue;
		}
		if (head === "sudo" || head === "env" || head === "nice" || head === "time") {
			rest.shift();
			while (rest[0] && (rest[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]))) rest.shift();
			continue;
		}
		if (["nohup", "builtin", "command", "exec", "stdbuf"].includes(head)) {
			rest.shift();
			while (rest[0] && rest[0].startsWith("-")) rest.shift();
			continue;
		}
		if (head === "xargs") {
			rest.shift();
			while (rest[0] && rest[0].startsWith("-")) rest.shift();
			continue;
		}
		if (head === "cmd" && rest[1] && /^\/[ck]$/i.test(rest[1])) {
			rest.shift();
			rest.shift();
			continue;
		}
		if (head === "powershell" || head === "pwsh") {
			rest.shift();
			const idx = rest.findIndex((t) => /^-(c|command)$/i.test(t));
			if (idx >= 0) {
				// -c / -Command 后面的载荷可能整块是一个带引号的 token，重新切一次
				rest = tokenize(rest.slice(idx + 1).join(" "));
				continue;
			}
			return [];
		}
		return rest;
	}
}

function parseArgs(
	args: string[],
	shortWithArg: string[] = [],
	longWithArg: string[] = [],
): { shorts: Set<string>; longs: string[]; pos: string[]; afterDD: string[]; hasDD: boolean } {
	const shorts = new Set<string>();
	const longs: string[] = [];
	const pos: string[] = [];
	const dd = args.indexOf("--");
	const before = dd >= 0 ? args.slice(0, dd) : args;
	const afterDD = dd >= 0 ? args.slice(dd + 1) : [];
	for (let i = 0; i < before.length; i++) {
		const t = before[i];
		if (t.startsWith("--")) {
			longs.push(t);
			const name = t.split("=")[0];
			if (longWithArg.includes(name) && !t.includes("=")) i++;
			continue;
		}
		if (t.startsWith("-") && t.length > 1) {
			for (let j = 1; j < t.length; j++) {
				shorts.add(t[j]);
				if (shortWithArg.includes(t[j])) break;
			}
			continue;
		}
		pos.push(t);
	}
	return { shorts, longs, pos, afterDD, hasDD: dd >= 0 };
}

function gitHit(tokens: string[]): Hit | null {
	// 跳过 git 全局参数，拿到子命令
	let i = 0;
	while (i < tokens.length) {
		const t = tokens[i];
		if (t === "--") {
			i++;
			break;
		}
		if (GIT_GLOBAL_WITH_ARG.has(t)) {
			i += 2;
			continue;
		}
		if (t.startsWith("-")) {
			i++;
			continue;
		}
		break;
	}
	const sub = tokens[i];
	const args = tokens.slice(i + 1);
	const reject = (what: string): Hit => ({
		kind: "git",
		reason: `${what} 会丢掉内容，已拒绝`,
		targets: [],
		simple: false,
	});
	if (!sub) return null;

	switch (sub) {
		case "clean": {
			const { shorts, longs } = parseArgs(args, ["e"], ["--exclude"]);
			const dryRun = shorts.has("n") || longs.includes("--dry-run");
			return dryRun ? null : reject("git clean（丢弃未跟踪文件，不可恢复）");
		}
		case "reset":
			return parseArgs(args).longs.includes("--hard") ? reject("git reset --hard") : null;
		case "checkout": {
			const { shorts, longs, pos, hasDD, afterDD } = parseArgs(args, ["b", "B", "U"], [
				"--orphan", "--conflict", "--unified", "--pathspec-from-file",
			]);
			if (shorts.has("f") || longs.includes("--force")) return reject("git checkout --force");
			if (hasDD && afterDD.length > 0) return reject("git checkout -- <路径>");
			const creating = shorts.has("b") || shorts.has("B") || longs.some((o) => o === "--orphan" || o.startsWith("--orphan="));
			if (pos.some((p) => p === "." || p.startsWith("./") || p.startsWith("../"))) {
				return reject("git checkout <路径>（会覆盖工作区改动）");
			}
			if (!creating && pos.length >= 2) return reject("git checkout <分支> <路径>");
			return null;
		}
		case "restore": {
			const { shorts, longs } = parseArgs(args, ["s", "U"], [
				"--source", "--conflict", "--unified", "--pathspec-from-file",
			]);
			let staged = shorts.has("S") || longs.includes("--staged");
			if (longs.includes("--no-staged")) staged = false;
			let worktree = shorts.has("W") || longs.includes("--worktree");
			if (longs.includes("--no-worktree")) worktree = false;
			return staged && !worktree ? null : reject("git restore（会覆盖工作区改动）");
		}
		case "stash": {
			const { pos } = parseArgs(args);
			return pos[0] === "drop" || pos[0] === "clear" ? reject(`git stash ${pos[0]}`) : null;
		}
		case "branch": {
			const { shorts, longs } = parseArgs(args, ["u"], [
				"--set-upstream-to", "--contains", "--no-contains", "--merged", "--no-merged",
				"--points-at", "--sort", "--format",
			]);
			if (shorts.has("D")) return reject("git branch -D（丢弃分支上的提交）");
			const del = shorts.has("d") || longs.includes("--delete");
			const force = shorts.has("f") || longs.includes("--force");
			return del && force ? reject("git branch -d --force") : null;
		}
		case "push": {
			const { shorts, longs, pos, afterDD } = parseArgs(args, ["o"], [
				"--repo", "--receive-pack", "--exec", "--push-option",
			]);
			if (shorts.has("f") || shorts.has("d")) return reject("git push --force / --delete");
			if (longs.some((o) => o === "--force" || o === "--delete" || o.startsWith("--force-with-lease"))) {
				return reject("git push --force / --delete");
			}
			const refspecs = [...pos.slice(1), ...afterDD];
			if (refspecs.some((r) => r.startsWith(":"))) return reject("git push（删除远程分支）");
			return null;
		}
		case "worktree": {
			const { shorts, longs, pos } = parseArgs(args);
			if (pos[0] === "remove" && (shorts.has("f") || longs.includes("--force"))) {
				return reject("git worktree remove --force");
			}
			return null;
		}
		default:
			return null;
	}
}

function analyzeSegment(segment: string): { hits: Hit[]; mv: string[] } {
	const hits: Hit[] = [];
	const mv: string[] = [];
	const tokens = stripWrappers(tokenize(segment));
	if (tokens.length === 0) return { hits, mv };

	// bash -c / sh -c "..." → 按内层命令再看一遍
	const shell = basename(tokens[0]).toLowerCase();
	if (SHELLS.has(shell)) {
		const cIdx = tokens.findIndex((t) => t === "-c");
		if (cIdx >= 0) {
			const inner = tokens.slice(cIdx + 1).join(" ");
			if (inner.trim()) {
				const nested = analyze(inner);
				return { hits: nested.hits, mv: nested.mv };
			}
		}
		return { hits, mv };
	}

	const bin = shell;
	const rest = tokens.slice(1);

	if (bin === "git") {
		const hit = gitHit(rest);
		if (hit) hits.push(hit);
		return { hits, mv };
	}

	if (DELETE_BINS.has(bin)) {
		const operands = rest.filter((t) => !t.startsWith("-"));
		hits.push({
			kind: "delete",
			reason: `${tokens[0]} ${operands.length > 0 ? operands.join(" ") : ""}`.trim(),
			targets: operands,
			simple: false,
		});
		return { hits, mv };
	}

	if (bin === "find") {
		const deleteFlag = rest.some((t) => t === "-delete");
		const execIdx = rest.findIndex((t) => t === "-exec" || t === "-execdir" || t === "-ok");
		const execDelete =
			execIdx >= 0 &&
			rest.slice(execIdx + 1).some((t) => DELETE_BINS.has(basename(t).toLowerCase()));
		if (deleteFlag || execDelete) {
			hits.push({
				kind: "delete",
				reason: `find ${deleteFlag ? "-delete" : "-exec 删除"}`,
				targets: [],
				simple: false,
			});
		}
		return { hits, mv };
	}

	if (bin === "rsync" && rest.some((t) => t.startsWith("--delete"))) {
		hits.push({ kind: "delete", reason: "rsync --delete", targets: [], simple: false });
		return { hits, mv };
	}

	if (bin === "dd" && rest.some((t) => t.startsWith("of="))) {
		hits.push({ kind: "delete", reason: `dd ${rest.join(" ")}`, targets: [], simple: false });
		return { hits, mv };
	}

	if (bin === "mv") {
		mv.push(segment);
	}

	return { hits, mv };
}

function analyze(command: string): { hits: Hit[]; mv: string[]; segments: string[] } {
	const segments = splitSegments(command);
	const hits: Hit[] = [];
	const mv: string[] = [];
	for (const seg of segments) {
		const result = analyzeSegment(seg);
		hits.push(...result.hits);
		mv.push(...result.mv);
	}
	// 命令形态简单 → 扩展可以自己执行"移入回收站"，不必拦死
	if (segments.length === 1 && hits.length === 1 && hits[0].kind === "delete") {
		const tokens = stripWrappers(tokenize(segments[0]));
		const simple =
			DELETE_BINS.has(basename(tokens[0] ?? "").toLowerCase()) &&
			hits[0].targets.length > 0 &&
			hits[0].targets.every((t) => !SHELL_METACHARS.test(t));
		hits[0].simple = simple;
	}
	return { hits, mv, segments };
}

// ---------------------------------------------------------------- 回收站

const PROTECTED_ROOTS = new Set(["/", "/etc", "/usr", "/bin", "/sbin", "/boot", "/sys", "/proc"].map((p) => p));

function checkTarget(abs: string): string | null {
	const p = posixPath(abs);
	if (PROTECTED_ROOTS.has(p.replace(/\/$/, ""))) return "不能删除系统根目录";
	if (/^[a-zA-Z]:\/?$/.test(p)) return "不能删除盘符根目录";
	if (p === posixPath(homedir())) return "不能删除用户主目录";
	if (p === posixPath(AGENT_DIR)) return "不能删除 pi agent 目录";
	if (isInside(abs, cfg.trashDir)) return "目标已经在回收站里";
	return null;
}

function uniqueDest(dest: string): string {
	if (!existsSync(dest)) return dest;
	let n = 1;
	for (;;) {
		const candidate = `${dest}.${n++}`;
		if (!existsSync(candidate)) return candidate;
	}
}

function moveToTrash(abs: string, destRoot: string): string {
	const dest = uniqueDest(join(destRoot, posixPath(abs).replace(/^([a-zA-Z]):/, "$1").replace(/^\/+/, "")));
	mkdirSync(dirname(dest), { recursive: true });
	try {
		renameSync(abs, dest);
	} catch {
		// 跨设备 / 权限受限 → 复制后删除
		cpSync(abs, dest, { recursive: true, dereference: false, force: true, preserveTimestamps: true });
		rmSync(abs, { recursive: true, force: true });
	}
	return dest;
}

interface MoveResult {
	moved: { from: string; to: string }[];
	skipped: { path: string; reason: string }[];
	batch: string;
}

function trashTargets(rawPaths: string[], cwd: string, label: string): MoveResult {
	const batch = join(cfg.trashDir, `${stamp()}-${label}`);
	const moved: MoveResult["moved"] = [];
	const skipped: MoveResult["skipped"] = [];

	for (const raw of rawPaths) {
		const abs = expandPath(raw, cwd);
		const problem = checkTarget(abs);
		if (problem) {
			skipped.push({ path: raw, reason: problem });
			continue;
		}
		const st = statSync(abs, { throwIfNoEntry: false });
		if (!st && !existsSync(abs)) {
			skipped.push({ path: raw, reason: "目标不存在" });
			continue;
		}
		try {
			moved.push({ from: abs, to: moveToTrash(abs, join(batch, "files")) });
		} catch (error) {
			skipped.push({ path: raw, reason: error instanceof Error ? error.message : String(error) });
		}
	}
	return { moved, skipped, batch };
}

function pruneTrash(): number {
	let entries: string[];
	try {
		entries = readdirSync(cfg.trashDir);
	} catch {
		return 0;
	}
	const cutoff = Date.now() - cfg.retentionDays * 86400 * 1000;
	let removed = 0;
	for (const name of entries) {
		const dir = join(cfg.trashDir, name);
		const st = statSync(dir, { throwIfNoEntry: false });
		if (!st?.isDirectory()) continue;
		if (st.mtimeMs >= cutoff) continue;
		try {
			rmSync(dir, { recursive: true, force: true });
			removed++;
		} catch {
			// 占用中就先留着
		}
	}
	return removed;
}

// ---------------------------------------------------------------- 拦截文案

function blockReason(hits: Hit[]): string {
	const lines = hits.map((h) => `- ${h.reason}`);
	return [
		"delete-guard：这个操作会删东西，已拦下。",
		...lines,
		"",
		"删除在本机一律走回收站：请改用 trash 工具，参数形如",
		'  {"paths":["<相对当前目录的路径>"],"reason":"一句话说明为什么删"}',
		"目标会被移到回收站，保留原路径结构，可随时搬回。",
		"确实需要不可恢复的删除（或需要执行被拒的 git 操作）时，把它写进交付报告交人工执行，不要尝试绕开。",
	].join("\n");
}

function truncateText(text: string, max = 8000): string {
	return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断）`;
}

// ---------------------------------------------------------------- 扩展

export default function deleteGuard(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		const removed = pruneTrash();
		if (removed > 0) log({ type: "prune", removed });
		if (cfg.notifyOnStart && ctx.hasUI) {
			ctx.ui.notify(`delete-guard：删除会进回收站（${cfg.trashDir}），保留 ${cfg.retentionDays} 天`, "info");
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		// 1) write 覆盖已有文件：先留底
		if (event.toolName === "write" && cfg.backupWriteOverwrite) {
			const input = event.input as { path?: string };
			const raw = typeof input?.path === "string" ? input.path : "";
			if (raw) {
				const abs = expandPath(raw, ctx.cwd);
				const st = statSync(abs, { throwIfNoEntry: false });
				if (st?.isFile() && st.size > 0 && st.size <= cfg.maxBackupBytes) {
					try {
						const dest = join(cfg.trashDir, `${stamp()}-overwrite`, "overwrite", posixPath(abs).replace(/^([a-zA-Z]):/, "$1").replace(/^\/+/, ""));
						mkdirSync(dirname(dest), { recursive: true });
						cpSync(abs, uniqueDest(dest));
						log({ type: "overwrite-backup", path: abs, saved: dest });
					} catch (error) {
						log({ type: "overwrite-backup-failed", path: abs, error: String(error) });
					}
				}
			}
			return undefined;
		}

		// 2) bash / powershell 里的删除和危险 git
		if (event.toolName !== "bash" && event.toolName !== "powershell") return undefined;
		const command = (event.input as { command?: string })?.command;
		if (typeof command !== "string" || !command.trim()) return undefined;

		const { hits, mv } = analyze(command);
		if (mv.length > 0 && cfg.logMv) log({ type: "mv", command, cwd: ctx.cwd });

		const blocking: Hit[] = [];
		const allowed: string[] = [];
		for (const hit of hits) {
			if (hit.kind === "git" || hit.targets.length === 0) {
				blocking.push(hit);
				continue;
			}
			const absTargets = hit.targets.map((t) => expandPath(t, ctx.cwd));
			if (absTargets.every((abs) => isAllowedTarget(abs))) {
				allowed.push(...hit.targets);
				log({ type: "allow", tool: event.toolName, command, targets: absTargets });
				continue;
			}
			blocking.push(hit);
		}

		if (blocking.length === 0) return undefined;

		log({ type: "block", tool: event.toolName, command, cwd: ctx.cwd, hits: blocking.map((h) => h.reason) });
		return { block: true, reason: blockReason(blocking) };
	});

	// 3) 自己敲的 ! / !! 命令
	pi.on("user_bash", (event) => {
		const command = event.command;
		const cwd = event.cwd;
		const { hits, mv } = analyze(command);
		if (mv.length > 0 && cfg.logMv) log({ type: "mv", command, cwd, source: "user_bash" });
		if (hits.length === 0) return undefined;

		const allAllowed =
			hits.every((h) => h.kind === "delete") &&
			hits.every((h) => h.targets.length > 0 && h.targets.every((t) => isAllowedTarget(expandPath(t, cwd))));

		if (allAllowed) {
			log({ type: "allow", command, cwd, source: "user_bash" });
			return undefined;
		}

		const simple = hits.length === 1 && hits[0].kind === "delete" && hits[0].simple;
		if (simple) {
			const result = trashTargets(hits[0].targets, cwd, "user");
			log({ type: "trash", command, cwd, source: "user_bash", moved: result.moved, skipped: result.skipped });
			const lines = [
				`delete-guard：${result.moved.length} 项已移入回收站 → ${result.batch}`,
				...result.moved.map((m) => `  搬走 ${m.from}`),
				...result.skipped.map((s) => `  跳过 ${s.path}（${s.reason}）`),
			];
			return {
				result: { output: lines.join("\n"), exitCode: 0, cancelled: false, truncated: false },
			};
		}

		log({ type: "block", command, cwd, source: "user_bash", hits: hits.map((h) => h.reason) });
		return {
			result: {
				output: `${blockReason(hits)}\n（这是一条你在终端直接敲的命令；拆成单条 rm 可以自动进回收站，复杂的就换别的方式。）`,
				exitCode: 1,
				cancelled: false,
				truncated: false,
			},
		};
	});

	// 4) trash 工具：模型侧唯一受支持的删除方式
	pi.registerTool({
		name: "trash",
		label: "移入回收站",
		description:
			"删除文件或目录的唯一受支持方式：把目标移动到回收站（默认 ~/.pi/agent/trash/<时间戳>/），保留原绝对路径结构，可随时搬回。用它代替 rm / del / Remove-Item。",
		parameters: Type.Object({
			paths: Type.Array(Type.String({ description: "要移入回收站的文件或目录；相对路径按当前工作目录解析" }), {
				minItems: 1,
			}),
			reason: Type.Optional(Type.String({ description: "为什么删，会写进日志" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = trashTargets(params.paths, ctx.cwd, "tool");
			log({
				type: "trash",
				source: "tool",
				reason: params.reason ?? null,
				cwd: ctx.cwd,
				moved: result.moved,
				skipped: result.skipped,
			});
			if (result.moved.length === 0) {
				const text = [
					"没有东西被移走。",
					...result.skipped.map((s) => `- ${s.path}：${s.reason}`),
					`白名单内的临时文件和构建产物（node_modules、dist、*.log 等）可以直接用 rm 真删。`,
				].join("\n");
				return {
					content: [{ type: "text" as const, text }],
					details: { moved: [], skipped: result.skipped, batch: result.batch },
					isError: true,
				};
			}
			const text = truncateText(
				[
					`已移入回收站：${result.moved.length} 项`,
					`批目录：${result.batch}`,
					...result.moved.map((m) => `- ${m.from}`),
					...result.skipped.map((s) => `- 跳过 ${s.path}：${s.reason}`),
					"",
					`保留 ${cfg.retentionDays} 天；要恢复就把文件从批目录搬回原路径。`,
				].join("\n"),
			);
			return {
				content: [{ type: "text" as const, text }],
				details: { moved: result.moved, skipped: result.skipped, batch: result.batch },
			};
		},
	});

	// 5) /trash：看回收站，方便手工恢复
	pi.registerCommand("trash", {
		description: "列出回收站最近的批次",
		handler: async (_args, ctx) => {
			let entries: string[] = [];
			try {
				entries = readdirSync(cfg.trashDir).sort().reverse().slice(0, 10);
			} catch {
				entries = [];
			}
			const lines = [`回收站：${cfg.trashDir}`, `保留 ${cfg.retentionDays} 天`, ""];
			if (entries.length === 0) lines.push("（空）");
			for (const name of entries) lines.push(`- ${name}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
