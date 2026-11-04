/**
 * End-to-end probe for the wiki surface. Drives the extension's own
 * registered tool handlers through a stub ExtensionAPI against a throwaway
 * vault — the same path the host takes, minus a model.
 *
 *   bun run smoke   → exit 0 when every assertion holds
 *
 * Covers: tool registration set, zero implicit hooks, write → link → search →
 * backlinks → read, explicit not-found, INDEX.md generation, and idempotent
 * re-writes (byte-identical vault).
 */

import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import obsidianWiki from "../src/extension/index";

type ToolResult = { content: { type: string; text: string }[]; details: Record<string, unknown> };

/** Minimal stand-in for the host's zod shim: registration only, no validation. */
function schemaField(): unknown {
	const field: Record<string, unknown> = {};
	field.describe = () => field;
	field.optional = () => field;
	return field;
}

const zod = { string: schemaField, number: schemaField, boolean: schemaField, array: schemaField, object: schemaField };

const tools = new Map<string, { name: string; execute: (...args: unknown[]) => Promise<ToolResult> }>();
const hooks: string[] = [];
const commands = new Map<string, unknown>();

obsidianWiki({
	zod,
	setLabel() {},
	registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<ToolResult> }) {
		tools.set(tool.name, tool);
	},
	registerCommand(name: string, options: unknown) {
		commands.set(name, options);
	},
	on(event: string) {
		hooks.push(event);
	},
	logger: { warn() {}, info() {}, debug() {}, error() {} },
} as never);

/** Every markdown file in the vault, excluding Obsidian's own config. */
async function snapshot(root: string, prefix = ""): Promise<Array<[string, string]>> {
	const out: Array<[string, string]> = [];
	for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
		if (entry.name.startsWith(".")) continue;
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) out.push(...(await snapshot(root, rel)));
		else if (entry.name.endsWith(".md")) out.push([rel, await readFile(join(root, rel), "utf8")]);
	}
	return out.sort(([a], [b]) => a.localeCompare(b));
}

const ALPHA = "Alpha is the wiki plugin. Deploys are tracked in [[deployment-notes]].";
const DEPLOY = "Deployment goes through the [[project-alpha]] pipeline.";

async function main(): Promise<void> {
	const workdir = await mkdtemp(join(tmpdir(), "wiki-smoke-"));
	const vault = join(workdir, "vault");
	process.env.OMP_MEMORY_VAULT = vault;
	const ctx = { cwd: workdir, ui: { notify() {} } };

	async function call(name: string, params: unknown): Promise<ToolResult> {
		const tool = tools.get(name);
		assert.ok(tool, `${name} is not registered`);
		return tool.execute("smoke", params, undefined, undefined, ctx);
	}

	try {
		assert.deepEqual([...tools.keys()].sort(), ["wiki_backlinks", "wiki_read", "wiki_search", "wiki_write"]);
		assert.deepEqual([...commands.keys()], ["vault"]);
		assert.deepEqual(hooks, [], "extension installed implicit hooks");

		const created = await call("wiki_write", { title: "Project Alpha", content: ALPHA, tags: ["projects"] });
		assert.equal(created.details.path, "topics/project-alpha.md");
		assert.equal(created.details.created, true);

		const linked = await call("wiki_write", { title: "Deployment Notes", content: DEPLOY });
		assert.equal(linked.details.created, true);

		const hits = await call("wiki_search", { query: "alpha" });
		assert.equal((hits.details.paths as string[])[0], "topics/project-alpha.md");

		const inbound = await call("wiki_backlinks", { page: "project-alpha" });
		assert.deepEqual(inbound.details.paths, ["topics/deployment-notes.md"]);

		const page = await call("wiki_read", { page: "project-alpha" });
		assert.equal(page.details.found, true);
		assert.match(page.content[0]?.text ?? "", /Alpha is the wiki plugin/);

		const missing = await call("wiki_read", { page: "no-such-concept" });
		assert.equal(missing.details.found, false);
		assert.match(missing.content[0]?.text ?? "", /^No wiki page at topics\/no-such-concept\.md\.$/);

		const master = await call("wiki_read", { page: "INDEX.md" });
		assert.match(master.content[0]?.text ?? "", /\[\[project-alpha\]\]/);
		assert.match(master.content[0]?.text ?? "", /\[\[deployment-notes\]\]/);

		const before = await snapshot(vault);
		assert.deepEqual(
			before.map(([path]) => path),
			["INDEX.md", "topics/deployment-notes.md", "topics/project-alpha.md"],
		);

		await call("wiki_write", { title: "Project Alpha", content: ALPHA, tags: ["projects"] });
		await call("wiki_write", { title: "Deployment Notes", content: DEPLOY });
		assert.deepEqual(await snapshot(vault), before, "identical re-writes changed the vault");

		console.log(`smoke ok: ${before.length} files · ${tools.size} tools · ${hooks.length} hooks`);
	} finally {
		await rm(workdir, { recursive: true, force: true });
	}
}

await main();
