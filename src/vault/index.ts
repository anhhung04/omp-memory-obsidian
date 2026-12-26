/**
 * Full-text search over topic pages. The vault may be edited directly in
 * Obsidian, so every query rebuilds from disk rather than serving stale data.
 */

import type { VaultStore } from "./store";
import { extractLinks, TOPICS_PREFIX } from "./wiki";

export interface SearchHit {
	path: string;
	title: string;
	snippet: string;
	score: number;
	/** Slugs the hit page links to, for "see also" expansion. */
	related: string[];
}

const STOPWORDS: Record<string, true> = {
	the: true, and: true, for: true, with: true, that: true, this: true,
	from: true, into: true, are: true, was: true, were: true, has: true,
	have: true, had: true, not: true, but: true, you: true, your: true,
	how: true, what: true, when: true, why: true, which: true, use: true,
	used: true, using: true, can: true, could: true, should: true, would: true,
	// Query-side noise typical in prompts.
	please: true, tell: true, show: true, explain: true, about: true,
};

export function tokenize(text: string): string[] {
	const tokens = text.toLowerCase().match(/[a-z0-9][a-z0-9_-]*/g) ?? [];
	// STOPWORDS is a normal object; Object.hasOwn avoids treating inherited
	// names such as "constructor" and "__proto__" as stopwords.
	return tokens.filter(t => t.length > 1 && !Object.hasOwn(STOPWORDS, t));
}

interface Doc {
	path: string;
	title: string;
	body: string;
	/** Term frequency over the body. */
	tf: Record<string, number>;
	titleTokens: Record<string, true>;
	tagTokens: Record<string, true>;
	links: string[];
}

const TITLE_BOOST = 3;
const TAG_BOOST = 2;
const SNIPPET_CHARS = 240;

export class VaultIndex {
	private docs: Doc[] = [];

	constructor(private readonly store: VaultStore) {}

	private async collect(): Promise<Doc[]> {
		const docs: Doc[] = [];
		for (const path of await this.store.listPages()) {
			// topics/ is the wiki; INDEX.md is generated from it, so indexing it
			// would duplicate every title in the results.
			if (!path.startsWith(TOPICS_PREFIX) || !path.endsWith(".md")) continue;
			const page = await this.store.readPage(path);
			if (!page) continue;
			// Null-prototype dictionaries: tokens like "__proto__" must be ordinary
			// keys, not Object.prototype accessors.
			const tf = Object.create(null) as Record<string, number>;
			for (const token of tokenize(`${page.meta.title}\n${page.body}`)) {
				tf[token] = (tf[token] ?? 0) + 1;
			}
			const titleTokens = Object.create(null) as Record<string, true>;
			for (const token of tokenize(page.meta.title)) titleTokens[token] = true;
			const tagTokens = Object.create(null) as Record<string, true>;
			for (const token of tokenize((page.meta.tags ?? []).join(" "))) tagTokens[token] = true;
			docs.push({ path, title: page.meta.title, body: page.body, tf, titleTokens, tagTokens, links: extractLinks(page.body) });
		}
		return docs;
	}

	async rebuild(): Promise<number> {
		const docs = await this.collect();
		this.docs = docs;
		return docs.length;
	}

	async search(query: string, limit = 8): Promise<SearchHit[]> {
		// Use this call's own snapshot: concurrent searches must not read another
		// search's in-flight rebuild through the shared cache.
		const docs = await this.collect();
		this.docs = docs;
		const queryTokens = [...new Set(tokenize(query))];
		if (!queryTokens.length) return [];

		const hits: SearchHit[] = [];
		for (const doc of docs) {
			let score = 0;
			for (const token of queryTokens) {
				score += doc.tf[token] ?? 0;
				if (doc.titleTokens[token]) score += TITLE_BOOST;
				if (doc.tagTokens[token]) score += TAG_BOOST;
			}
			if (score <= 0) continue;
			hits.push({ path: doc.path, title: doc.title, snippet: snippetFor(doc.body, queryTokens), score, related: doc.links });
		}
		hits.sort((a, b) => b.score - a.score);
		return hits.slice(0, Math.max(0, limit));
	}
}

function snippetFor(body: string, queryTokens: string[]): string {
	for (const line of body.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("---")) continue;
		const lower = trimmed.toLowerCase();
		if (queryTokens.some(token => lower.includes(token))) {
			return trimmed.length > SNIPPET_CHARS ? `${trimmed.slice(0, SNIPPET_CHARS)}…` : trimmed;
		}
	}
	const first = body.split("\n").find(line => line.trim() && !line.trim().startsWith("#"))?.trim() ?? "";
	return first.length > SNIPPET_CHARS ? `${first.slice(0, SNIPPET_CHARS)}…` : first;
}
