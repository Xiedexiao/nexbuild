// Pure policy guards shared by the platform extension (runs inside the pi process) and tests.
// The extension blocks tool calls with these verdicts; blocks are surfaced to the timeline as
// agent.progress.updated{step:"policy"} via a prefixed ctx.ui.notify (see markers below).
import { isAbsolute, normalize, resolve, sep } from "node:path";

/** Title prefix marking extension_ui_request dialogs that come from the ask_user tool. */
export const NB_ASK_TITLE_PREFIX = "[nb-ask]";
/** Message prefix marking ctx.ui.notify calls that report a policy block. */
export const NB_POLICY_NOTIFY_PREFIX = "[nb-policy]";

export interface GuardVerdict {
	block: true;
	reason: string;
}

interface BashRule {
	name: string;
	pattern: RegExp;
	reason: string;
}

// Heuristic blacklist (architecture §10). Matches are case-insensitive where noted; patterns use
// word boundaries to reduce false positives. This is a first line of defense inside the worker
// container, not a sandbox.
export const BASH_BLOCK_RULES: readonly BashRule[] = [
	{
		name: "rm-root",
		pattern: /\brm\s+(?:-\w+\s+)*(?:--\s+)?(?:\/(?:\*|[\s;|&)]|$)|~\/?(?:[\s;|&)]|$)|\$HOME(?:[\s;|&)]|$))/i,
		reason: "deleting root or home directories is forbidden",
	},
	{ name: "mkfs", pattern: /\bmkfs(?:\.\w+)?\b/i, reason: "filesystem formatting is forbidden" },
	{ name: "dd-device", pattern: /\bdd\b[^\n|;&]*\bof=\/dev\//i, reason: "raw writes to devices are forbidden" },
	{
		name: "device-redirect",
		pattern: />\s*\/dev\/(?:sd|hd|nvme|vd|disk)/i,
		reason: "raw writes to devices are forbidden",
	},
	{ name: "power", pattern: /\b(?:shutdown|reboot|poweroff|halt)\b/i, reason: "power state changes are forbidden" },
	{ name: "init-power", pattern: /\binit\s+[06]\b/, reason: "power state changes are forbidden" },
	{
		name: "container-runtime",
		pattern: /\b(?:docker|podman|kubectl|nerdctl)\b/i,
		reason: "container/cluster runtimes are forbidden",
	},
	{ name: "remote-shell", pattern: /\b(?:ssh|scp|sftp)\b/i, reason: "remote shell/copy is forbidden" },
	{ name: "privilege", pattern: /\b(?:sudo|doas|su)\b/i, reason: "privilege escalation is forbidden" },
	{
		name: "curl-pipe-shell",
		pattern: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|node|python3?|perl|ruby)\b/i,
		reason: "piping downloads into a shell is forbidden",
	},
	{ name: "netcat-exec", pattern: /\b(?:nc|ncat|netcat)\b[^\n]*\s-e\b/i, reason: "netcat exec is forbidden" },
	{ name: "dev-tcp", pattern: /\/dev\/(?:tcp|udp)\//i, reason: "bash network redirects are forbidden" },
	{
		name: "chmod-root",
		pattern: /\bch(?:mod|own)\b[^\n]*\s\/(?:\s|\*|$)/i,
		reason: "changing permissions on / is forbidden",
	},
	{ name: "fork-bomb", pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: "fork bombs are forbidden" },
	{
		name: "npm-account",
		pattern: /\bnpm\s+(?:publish|login|adduser|logout|owner|token)\b/i,
		reason: "npm registry account operations are forbidden",
	},
	{
		name: "npm-registry",
		pattern: /\bnpm\s+config\s+set\s+registry\b/i,
		reason: "only the public npm registry is allowed",
	},
	{ name: "git-push", pattern: /\bgit\s+push\b/i, reason: "pushing to remote repositories is forbidden" },
	{ name: "crontab", pattern: /\bcrontab\b/i, reason: "scheduled task manipulation is forbidden" },
	{
		name: "firewall",
		pattern: /\b(?:iptables|nft|ufw|firewall-cmd)\b/i,
		reason: "firewall manipulation is forbidden",
	},
	{ name: "history-tamper", pattern: /\bhistory\s+-c\b|\bHISTFILE=/i, reason: "shell history tampering is forbidden" },
];

/** First matching blacklist rule for a bash command, or null when allowed. */
export function checkBashCommand(command: string): GuardVerdict | null {
	for (const rule of BASH_BLOCK_RULES) {
		if (rule.pattern.test(command)) {
			return { block: true, reason: `platform policy: ${rule.reason} [${rule.name}]` };
		}
	}
	return null;
}

/**
 * Path guard for file tools: the resolved absolute path must stay inside the workspace root.
 * Uses lexical resolution (no symlink walk); symlink escapes are contained by the worker
 * container boundary in v1 (architecture §10, S0).
 */
export function checkPathInsideWorkspace(pathArg: string, workspaceRoot: string): GuardVerdict | null {
	if (typeof pathArg !== "string" || pathArg === "") {
		return { block: true, reason: "platform policy: empty path argument" };
	}
	const root = resolve(workspaceRoot);
	const resolved = isAbsolute(pathArg) ? normalize(pathArg) : resolve(root, pathArg);
	if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) {
		return { block: true, reason: `platform policy: path escapes the workspace: ${pathArg}` };
	}
	return null;
}

/** File tools guarded by the path check. */
export const GUARDED_PATH_TOOLS: readonly string[] = ["write", "edit", "read"];
