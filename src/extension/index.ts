/**
 * omp-memory-obsidian — an Obsidian wiki the agent maintains through explicit tools.
 *
 * Registered surface:
 *   wiki_write      create/replace one concept page (topics/<slug>.md), rebuild INDEX.md
 *   wiki_read       read a page by title or vault-relative path
 *   wiki_search     full-text search over topic pages
 *   wiki_backlinks  list pages whose body links [[page]]
 *   /vault          stats | path | reindex
 *
 * No event handlers are installed: nothing is recalled, injected, or written
 * unless the model calls a tool, so the vault stays exactly what a human sees
 * in Obsidian.
 *
 * Vault root resolution (first match wins):
 *   1. OMP_MEMORY_VAULT env var
 *   2. <cwd>/.omp/agent-wiki-vault when that directory already exists
 *   3. Default root — native Windows: %USERPROFILE%\Documents\agent-wiki-vault;
 *      under WSL: C:\Users\<user>\Documents\agent-wiki-vault via drvfs so
 *      Windows Obsidian can open it; elsewhere ~/.omp/agent/agent-wiki-vault
 *      (created on demand). Set OMP_MEMORY_WINDOWS_USER when the Linux user
 *      name differs from the Windows profile folder name. The env var names
 *      predate the wiki reframe and are kept so existing configs keep working.
 *
 * Vault runtimes are keyed by vault root and shared across rebound sessions.
 */

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { VaultIndex } from "../vault/index";
import { defaultVaultRoot } from "../vault/platform";
import { VaultStore } from "../vault/store";
import { backlinks, extractLinks, INDEX_FILE, pagePath, pageSlug, rebuildIndex } from "../vault/wiki";
import { TOOL_BACKLINKS, TOOL_READ, TOOL_SEARCH, TOOL_WRITE } from "./tools";

interface VaultRuntime {
	root: string;
	store: VaultStore;
	index: VaultIndex;
}

/** Shared across rebound subagent sessions — see extension loader semantics. */
const runtimes = new Map<string, VaultRuntime>();

// Tool execute() params are validated against the omptype schema by the host
// before dispatch; the zod shim's Static<> resolves unknown, so annotate the
// validated shapes directly.
interface WriteParams {
	title: string;
	content: string;
	tags?: string[];
}
interface ReadParams {
	page: string;
}
interface SearchParams {
	query: string;
	limit?: number;
}
interface BacklinksParams {
	page: string;
}

function resolveVaultRoot(cwd: string): string {
	const env = process.env.OMP_MEMORY_VAULT?.trim();
	if (env) return resolve(env.replace(/^~(?=\/|$)/, homedir()));
	const projectVault = join(cwd, ".omp", "agent-wiki-vault");
	if (existsSync(projectVault)) return projectVault;
	return defaultVaultRoot();
}

export default function obsidianWiki(pi: ExtensionAPI): void {
	const z = pi.zod;
	pi.setLabel("Obsidian wiki");

	async function getRuntime(ctx: ExtensionContext): Promise<VaultRuntime> {
		const root = resolveVaultRoot(ctx.cwd);
		const existing = runtimes.get(root);
		if (existing) return existing;
		const store = await VaultStore.open(root);
		const runtime: VaultRuntime = { root, store, index: new VaultIndex(store) };
		runtimes.set(root, runtime);
		return runtime;
	}

	pi.registerTool({
		name: TOOL_WRITE,
		label: "Wiki Write",
		description:
			"Create or replace one concept page in the Obsidian wiki (topics/<slug>.md, slug derived from the title). Writing the same title again updates that page in place: the body is replaced, `created` is kept, tags are merged, and INDEX.md is regenerated. Keep one concept per page and link related concepts with [[slug]] inside the content; dangling links are fine. An identical re-write is a no-op.",
		parameters: z.object({
			title: z.string().describe("Concept title; the page slug is derived from it"),
			content: z.string().describe("Full markdown body for the page, [[wikilinks]] inline"),
			tags: z.array(z.string()).optional().describe("Tags used to group the page in INDEX.md"),
		}),
		async execute(_toolCallId, params: WriteParams, _signal, _onUpdate, ctx) {
			const rt = await getRuntime(ctx);
			const result = await rt.store.writeTopic({ title: params.title, body: params.content, tags: params.tags });
			const pages = await rebuildIndex(rt.store);
			const links = extractLinks(params.content);
			const verb = result.created ? "Created" : result.changed ? "Updated" : "Unchanged";
			const lines = [`${verb} ${result.path} (${pages} pages in ${INDEX_FILE}).`];
			if (links.length) lines.push(`Links out: ${links.map(slug => `[[${slug}]]`).join(", ")}.`);
			return { content: [{ type: "text", text: lines.join("\n") }], details: { ...result, links, pages } };
		},
	});

	pi.registerTool({
		name: TOOL_READ,
		label: "Wiki Read",
		description:
			'Read a page by concept title ("omp config") or vault-relative path ("topics/omp-config.md", "INDEX.md"). Returns the markdown body; frontmatter is included in structured details. A missing page is reported explicitly rather than treated as empty.',
		parameters: z.object({
			page: z.string().describe("Concept title or vault-relative path"),
		}),
		async execute(_toolCallId, params: ReadParams, _signal, _onUpdate, ctx) {
			const rt = await getRuntime(ctx);
			const rel = pagePath(params.page);
			const page = await rt.store.readPage(rel);
			if (!page) {
				return { content: [{ type: "text", text: `No wiki page at ${rel}.` }], details: { found: false, path: rel } };
			}
			const meta = [
				`title: ${page.meta.title}`,
				page.meta.updated ? `updated: ${page.meta.updated}` : undefined,
				page.meta.tags?.length ? `tags: ${page.meta.tags.join(", ")}` : undefined,
			].filter(Boolean);
			return {
				content: [{ type: "text", text: page.body }],
				details: { found: true, path: rel, title: page.meta.title, updated: page.meta.updated, tags: page.meta.tags, frontmatter: meta.join("\n") },
			};
		},
	});

	pi.registerTool({
		name: TOOL_SEARCH,
		label: "Wiki Search",
		description:
			"Search the agent's Obsidian wiki (one page per concept). Use before answering questions about earlier decisions, user preferences, environment facts, or past sessions. Returns ranked hits with vault-relative paths, a snippet, and the [[links]] each page links out to; read full pages with wiki_read.",
		parameters: z.object({
			query: z.string().describe("Search query — keywords, concept names, tags"),
			limit: z.number().optional().describe("Max results, default 8"),
		}),
		async execute(_toolCallId, params: SearchParams, _signal, _onUpdate, ctx) {
			const rt = await getRuntime(ctx);
			const hits = await rt.index.search(params.query, params.limit ?? 8);
			if (!hits.length) {
				return { content: [{ type: "text", text: `No wiki pages match "${params.query}".` }], details: { hits: 0, paths: [] } };
			}
			const text = hits
				.map((hit, i) => {
					const seeAlso = hit.related.length ? ` · see also ${hit.related.map(slug => `[[${slug}]]`).join(", ")}` : "";
					return `${i + 1}. [[${pageSlug(hit.path)}]] — ${hit.title} (\`${hit.path}\`)\n   ${hit.snippet}${seeAlso}`;
				})
				.join("\n");
			return { content: [{ type: "text", text }], details: { hits: hits.length, paths: hits.map(hit => hit.path) } };
		},
	});

	pi.registerTool({
		name: TOOL_BACKLINKS,
		label: "Wiki Backlinks",
		description:
			"List the pages that link to a concept with [[page]] syntax — the wiki's inbound structure. Use it to see what depends on a page before rewriting or judging its importance.",
		parameters: z.object({
			page: z.string().describe('Concept title or path, e.g. "omp config" or "topics/omp-config.md"'),
		}),
		async execute(_toolCallId, params: BacklinksParams, _signal, _onUpdate, ctx) {
			const rt = await getRuntime(ctx);
			const slug = pageSlug(params.page);
			const found = await backlinks(rt.store, params.page);
			if (!found.length) {
				return { content: [{ type: "text", text: `No pages link to [[${slug}]].` }], details: { slug, count: 0, paths: [] } };
			}
			const text = [
				`${found.length} page${found.length === 1 ? "" : "s"} link to [[${slug}]]:`,
				...found.map(link => `- [[${link.slug}]] — ${link.title} (\`${link.path}\`)${link.snippet ? `: ${link.snippet}` : ""}`),
			].join("\n");
			return { content: [{ type: "text", text }], details: { slug, count: found.length, paths: found.map(link => link.path) } };
		},
	});

	pi.registerCommand("vault", {
		description: "Obsidian wiki: /vault stats | path | reindex",
		handler: async (args, ctx) => {
			const rt = await getRuntime(ctx);
			const sub = args.trim().split(/\s+/)[0] || "stats";
			switch (sub) {
				case "path": {
					ctx.ui.notify(`Wiki vault: ${rt.root}`, "info");
					return;
				}
				case "stats": {
					const pages = (await rt.store.listPages()).filter(path => path.startsWith("topics/"));
					ctx.ui.notify(`Wiki ${rt.root}: ${pages.length} pages`, "info");
					return;
				}
				case "reindex": {
					const docs = await rt.index.rebuild();
					const pages = await rebuildIndex(rt.store);
					ctx.ui.notify(`Rebuilt search index (${docs} pages) and ${INDEX_FILE} (${pages} pages).`, "info");
					return;
				}
				default:
					ctx.ui.notify("Usage: /vault stats | path | reindex", "warning");
			}
		},
	});
}
