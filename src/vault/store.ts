/**
 * VaultStore — file-backed CRUD over an Obsidian wiki vault.
 *
 * Layout:
 *   <root>/INDEX.md            generated map-of-content (see wiki.ts)
 *   <root>/topics/<slug>.md    one page per concept
 *   <root>/.obsidian/          minimal app config, so the folder opens as a vault
 *
 * Every page carries a small YAML frontmatter block. Writes are atomic
 * (tmp + rename) and serialized per vault-relative path, so concurrent
 * sessions rebound to the same process cannot interleave writes to a page.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface PageMeta {
	title: string;
	created: string; // ISO timestamp
	updated: string; // ISO timestamp
	tags?: string[];
}

export interface Page {
	/** Vault-relative posix path, e.g. "topics/omp-config.md". */
	path: string;
	meta: PageMeta;
	/** Markdown body after the frontmatter block. */
	body: string;
}

export function slugify(title: string): string {
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80)
		// The truncation can land on a separator; keep the slug readable by
		// pagePath(), which rejects a trailing dash.
		.replace(/-+$/, "");
	return slug || "untitled";
}

// ---------------------------------------------------------------------------
// Frontmatter codec — deliberately minimal: flat scalars plus string arrays.
// Strings serialize as JSON double-quoted scalars, which are valid YAML 1.2
// and parse correctly in Obsidian. Block-style arrays (`key:\n  - item`)
// produced by hand edits in Obsidian are accepted on read; unknown keys are
// ignored, so pages written by older versions keep parsing.
// ---------------------------------------------------------------------------

function serializeValue(value: string | number | string[]): string {
	if (Array.isArray(value)) return `[${value.map(v => JSON.stringify(v)).join(", ")}]`;
	if (typeof value === "number") return String(value);
	return JSON.stringify(value);
}

export function serializePage(meta: PageMeta, body: string): string {
	const keys = ["title", "created", "updated", "tags"] as const;
	const lines = ["---"];
	for (const key of keys) {
		const value = meta[key];
		if (value === undefined) continue;
		lines.push(`${key}: ${serializeValue(value)}`);
	}
	lines.push("---", "");
	return `${lines.join("\n")}${body.replace(/^\n+/, "")}`;
}

/** Split an inline `[a, "b, c"]` list on top-level commas only. */
function splitInlineList(inner: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quoted = false;
	let escaped = false;
	for (const ch of inner) {
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quoted) {
			current += ch;
			escaped = true;
			continue;
		}
		if (ch === '"') quoted = !quoted;
		if (ch === "," && !quoted) {
			parts.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	if (current.trim()) parts.push(current);
	return parts.map(p => p.trim()).filter(Boolean);
}

function parseScalar(raw: string): string | number | string[] {
	const value = raw.trim();
	if (value.startsWith("[") && value.endsWith("]")) {
		return splitInlineList(value.slice(1, -1)).map(item => {
			if (item.startsWith('"')) {
				try {
					return String(JSON.parse(item));
				} catch {
					return item.replace(/^"|"$/g, "");
				}
			}
			return item;
		});
	}
	if (/^-?\d+$/.test(value)) return Number(value);
	if (value.startsWith('"')) {
		try {
			return String(JSON.parse(value));
		} catch {
			return value.replace(/^"|"$/g, "");
		}
	}
	return value;
}

export function parsePage(path: string, raw: string): Page {
	const fallback: Page = { path, meta: { title: path, created: "", updated: "" }, body: raw };
	const opening = /^---[ \t]*\r?\n/.exec(raw);
	if (!opening) return fallback;
	const frontmatterStart = opening[0].length;
	// A closing fence must own its whole line. Matching a bare "\n---" prefix
	// also accepts "----" or "---not-a-fence" and truncates real content.
	const closing = /^---[ \t]*\r?$/gm;
	closing.lastIndex = frontmatterStart;
	const end = closing.exec(raw);
	if (!end) return fallback;
	const body = raw.slice(end.index + end[0].length).replace(/^\s*\n/, "");
	const meta = Object.create(null) as Record<string, string | number | string[]>;
	const lines = raw.slice(frontmatterStart, end.index).split(/\r?\n/);
	let arrayKey: string | undefined;
	for (const line of lines) {
		const blockItem = /^\s+-\s+(.*)$/.exec(line);
		if (blockItem && arrayKey) {
			const list = meta[arrayKey];
			if (Array.isArray(list)) list.push(parseScalar(blockItem[1]) as string);
			continue;
		}
		const kv = /^(\w+):\s*(.*)$/.exec(line);
		if (!kv) continue;
		const [, key, value] = kv;
		if (value === "") {
			// Possibly the head of a block-style array.
			meta[key] = [];
			arrayKey = key;
		} else {
			meta[key] = parseScalar(value);
			arrayKey = undefined;
		}
	}
	const asString = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : String(v));
	return {
		path,
		meta: {
			title: asString(meta.title) || path,
			created: asString(meta.created),
			updated: asString(meta.updated),
			tags: Array.isArray(meta.tags) ? (meta.tags as string[]).filter(t => typeof t === "string" && t) : undefined,
		},
		body,
	};
}

// ---------------------------------------------------------------------------
// Per-path write serialization. Handlers and tools can run concurrently
// across rebound sessions; this keeps same-page writes ordered.
// ---------------------------------------------------------------------------

const locks = new Map<string, Promise<unknown>>();

function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const prev = locks.get(key) ?? Promise.resolve();
	const run = prev.catch(() => {}).then(fn);
	locks.set(
		key,
		run.catch(() => {}),
	);
	return run;
}

export interface WriteTopicInput {
	title: string;
	/** Markdown body; replaced wholesale on update, never appended. */
	body: string;
	tags?: string[];
}

export interface WriteTopicResult {
	/** Vault-relative path, e.g. "topics/omp-config.md". */
	path: string;
	slug: string;
	created: boolean;
	/** False when an identical page already existed — the write was skipped. */
	changed: boolean;
}

/** Sorted, de-duplicated union; `undefined` when empty. */
function mergeTags(existing: string[] | undefined, incoming: string[] | undefined): string[] | undefined {
	const merged = [...new Set([...(existing ?? []), ...(incoming ?? [])].map(t => t.trim()).filter(Boolean))].sort();
	return merged.length ? merged : undefined;
}

export class VaultStore {
	private readonly listeners = new Set<(relPath: string) => void>();

	private constructor(readonly root: string) {}

	static async open(root: string): Promise<VaultStore> {
		// resolve() normalizes separators — abs() escape checks compare with sep.
		const resolved = resolve(root);
		await mkdir(join(resolved, "topics"), { recursive: true });
		// A `.obsidian` directory is what makes a folder a vault; Obsidian fills
		// in the rest on first open.
		const configDir = join(resolved, ".obsidian");
		await mkdir(configDir, { recursive: true });
		const appJson = join(configDir, "app.json");
		await writeFileIfMissing(appJson, "{}\n");
		return new VaultStore(resolved);
	}

	/** Subscribe to write/delete notifications (used by the search index). */
	onChange(listener: (relPath: string) => void): void {
		this.listeners.add(listener);
	}

	private emit(relPath: string): void {
		for (const listener of this.listeners) {
			try {
				listener(relPath);
			} catch {
				// A broken listener must not break the write path.
			}
		}
	}

	private abs(rel: string): string {
		const p = resolve(this.root, rel);
		if (p !== this.root && !p.startsWith(this.root + sep)) {
			throw new Error(`path escapes vault root: ${rel}`);
		}
		return p;
	}

	private async assertInsideVault(path: string): Promise<void> {
		const [root, target] = await Promise.all([realpath(this.root), realpath(path)]);
		const rel = relative(root, target);
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			throw new Error(`path escapes vault root: ${path}`);
		}
	}

	/**
	 * Validate the nearest existing parent before creating anything. Unlike
	 * checking after mkdir(), this cannot create directories through a symlink
	 * that escapes the vault when the final parent does not exist yet.
	 */
	private async assertParentInsideVault(path: string): Promise<void> {
		const root = await realpath(this.root);
		let ancestor = dirname(path);
		while (true) {
			try {
				const target = await realpath(ancestor);
				const rel = relative(root, target);
				if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
					throw new Error(`path escapes vault root: ${path}`);
				}
				return;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				const parent = dirname(ancestor);
				if (parent === ancestor) throw error;
				ancestor = parent;
			}
		}
	}

	async readPage(rel: string): Promise<Page | undefined> {
		const target = this.abs(rel);
		let raw: string;
		try {
			await this.assertInsideVault(target);
			raw = await readFile(target, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		return parsePage(rel, raw);
	}

	private async writeUnlocked(rel: string, meta: PageMeta, body: string): Promise<void> {
		const target = this.abs(rel);
		await this.assertParentInsideVault(target);
		await mkdir(dirname(target), { recursive: true });
		await this.assertInsideVault(dirname(target));
		// Exclusive create with an unguessable suffix: a pre-existing symlink or
		// stale temp file must never turn the atomic write into an overwrite
		// outside the vault.
		const tmp = `${target}.tmp-${process.pid}-${randomUUID()}`;
		try {
			await writeFile(tmp, serializePage(meta, body), { encoding: "utf8", flag: "wx" });
			await rename(tmp, target);
		} catch (error) {
			await rm(tmp, { force: true }).catch(() => {});
			throw error;
		}
		this.emit(rel);
	}

	async writePage(rel: string, meta: PageMeta, body: string): Promise<void> {
		return withLock(rel, () => this.writeUnlocked(rel, meta, body));
	}

	async deletePage(rel: string): Promise<boolean> {
		return withLock(rel, async () => {
			try {
				const target = this.abs(rel);
				await this.assertInsideVault(target);
				await rm(target);
				this.emit(rel);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
				throw error;
			}
		});
	}

	/**
	 * Create or replace one concept page at topics/<slug>.md. The body is
	 * replaced (a wiki page is rewritten as knowledge consolidates, never
	 * appended to); `created` is preserved, tags are unioned, and an
	 * identical re-write is a no-op so repeated calls stay idempotent.
	 */
	async writeTopic(input: WriteTopicInput, now: Date = new Date()): Promise<WriteTopicResult> {
		const slug = slugify(input.title);
		const rel = `topics/${slug}.md`;
		// Keep write normalization and parse output in the same shape so an
		// empty or whitespace-only body is idempotent too.
		const trimmed = input.body.trim();
		const body = trimmed ? `${trimmed}\n` : "";
		return withLock(rel, async () => {
			const iso = now.toISOString();
			const existing = await this.readPage(rel);
			const tags = mergeTags(existing?.meta.tags, input.tags);
			if (!existing) {
				await this.writeUnlocked(rel, { title: input.title, created: iso, updated: iso, tags }, body);
				return { path: rel, slug, created: true, changed: true };
			}
			const unchanged =
				existing.body === body &&
				existing.meta.title === input.title &&
				JSON.stringify(existing.meta.tags ?? []) === JSON.stringify(tags ?? []);
			if (unchanged) return { path: rel, slug, created: false, changed: false };
			await this.writeUnlocked(rel, { title: input.title, created: existing.meta.created || iso, updated: iso, tags }, body);
			return { path: rel, slug, created: false, changed: true };
		});
	}

	/** All vault-relative markdown paths, sorted; dotfiles skipped. */
	async listPages(): Promise<string[]> {
		const out: string[] = [];
		const walk = async (dir: string, prefix: string): Promise<void> => {
			let entries;
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
			for (const entry of entries) {
				if (entry.name.startsWith(".") || entry.name.endsWith(".tmp")) continue;
				const abs = join(dir, entry.name);
				const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
				if (entry.isDirectory()) await walk(abs, rel);
				else if (entry.isFile() && entry.name.endsWith(".md")) out.push(rel);
			}
		};
		await walk(this.root, "");
		return out.sort();
	}
}

async function writeFileIfMissing(path: string, content: string): Promise<void> {
	try {
		await writeFile(path, content, { encoding: "utf8", flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}
