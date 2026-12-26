import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VaultIndex } from "../src/vault/index";
import { VaultStore } from "../src/vault/store";
import { backlinks, extractLinks, INDEX_FILE, pagePath, pageSlug, rebuildIndex } from "../src/vault/wiki";

let dir: string;
let store: VaultStore;
let index: VaultIndex;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "vault-test-"));
	store = await VaultStore.open(dir);
	index = new VaultIndex(store);
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("extractLinks", () => {
	test("finds slugs, strips labels, dedupes case-insensitively", () => {
		const links = extractLinks("See [[Omp-Config|the config]] and [[omp-config]] plus [[other]]. Not [single] brackets.");
		expect(links).toEqual(["omp-config", "other"]);
	});
	test("normalizes title, folder, and markdown-extension link targets", () => {
		expect(extractLinks("[[Project Alpha]] [[topics/Project Alpha.md|alpha]] [[project-alpha]]")).toEqual(["project-alpha"]);
	});

	test("ignores empty and whitespace-only links", () => {
		expect(extractLinks("[[  ]] and [[]]")).toEqual([]);
	});
});

describe("page references", () => {
	test("titles and paths resolve to topic pages", () => {
		expect(pagePath("Omp Config")).toBe("topics/omp-config.md");
		expect(pagePath("topics/omp-config.md")).toBe("topics/omp-config.md");
		expect(pagePath("./topics/omp-config.md")).toBe("topics/omp-config.md");
		expect(pagePath(INDEX_FILE)).toBe("INDEX.md");
	});

	test("slugs are derived from topic paths and titles", () => {
		expect(pageSlug("Omp Config")).toBe("omp-config");
		expect(pageSlug("topics/omp-config.md")).toBe("omp-config");
		expect(pageSlug("INDEX.md")).toBe("index-md");
	});
	test("long generated paths remain readable", () => {
		const path = pagePath(`${"a".repeat(79)} b`);
		expect(path).toBe(`topics/${"a".repeat(79)}.md`);
		expect(pagePath(path)).toBe(path);
	});
	test("rejects arbitrary markdown paths", () => {
		expect(() => pagePath("../../outside.md")).toThrow("unsupported wiki page path");
		expect(() => pagePath("notes/private.md")).toThrow("unsupported wiki page path");
	});
});

describe("rebuildIndex", () => {
	test("groups topics by first tag and lists every page once", async () => {
		await store.writeTopic({ title: "B Topic", body: "x", tags: ["beta"] });
		await store.writeTopic({ title: "A Topic", body: "x", tags: ["alpha"] });
		await store.writeTopic({ title: "No Tag", body: "x" });

		expect(await rebuildIndex(store)).toBe(3);
		const master = await store.readPage(INDEX_FILE);
		const body = master?.body ?? "";
		expect(body).toContain("## alpha\n\n- [[a-topic]] — A Topic");
		expect(body).toContain("## beta\n\n- [[b-topic]] — B Topic");
		expect(body).toContain("## untagged\n\n- [[no-tag]] — No Tag");
		for (const slug of ["a-topic", "b-topic", "no-tag"]) {
			expect(body.split(`[[${slug}]]`)).toHaveLength(2);
		}
	});

	test("regenerating an unchanged index does not rewrite the file", async () => {
		await store.writeTopic({ title: "A Topic", body: "x", tags: ["alpha"] });
		await rebuildIndex(store);
		const before = await readFile(join(dir, INDEX_FILE), "utf8");
		await rebuildIndex(store);
		expect(await readFile(join(dir, INDEX_FILE), "utf8")).toBe(before);
	});

	test("reflects write and delete", async () => {
		await store.writeTopic({ title: "A Topic", body: "x" });
		await store.writeTopic({ title: "B Topic", body: "x" });
		await rebuildIndex(store);
		await store.deletePage("topics/b-topic.md");
		expect(await rebuildIndex(store)).toBe(1);
		expect((await store.readPage(INDEX_FILE))?.body).not.toContain("b-topic");
	});
});

describe("backlinks", () => {
	test("lists pages linking a concept, excluding the page itself", async () => {
		await store.writeTopic({ title: "Alpha", body: "Alpha is the base. See [[alpha]]." });
		await store.writeTopic({ title: "Beta", body: "Depends on [[alpha|the alpha page]]." });
		await store.writeTopic({ title: "Gamma", body: "Unrelated." });

		const inbound = await backlinks(store, "alpha");
		expect(inbound.map(link => link.path)).toEqual(["topics/beta.md"]);
		expect(inbound[0]?.title).toBe("Beta");
		expect(inbound[0]?.snippet).toBe("Depends on [[alpha|the alpha page]].");
	});

	test("accepts titles and paths, and reports nothing for unlinked pages", async () => {
		await store.writeTopic({ title: "Beta", body: "Links [[Alpha]]." });
		expect((await backlinks(store, "topics/alpha.md")).map(link => link.slug)).toEqual(["beta"]);
		expect(await backlinks(store, "gamma")).toEqual([]);
	});

	test("backlink order is locale-independent code-unit order", async () => {
		await store.writeTopic({ title: "A B", body: "Links [[target]]." });
		await store.writeTopic({ title: "AA", body: "Links [[target]]." });

		expect((await backlinks(store, "target")).map(link => link.slug)).toEqual(["a-b", "aa"]);
	});
});

describe("VaultIndex.search", () => {
	test("title match outranks body-only mention", async () => {
		await store.writeTopic({ title: "Mnemopi Backend", body: "SQLite storage.", tags: ["storage"] });
		await store.writeTopic({ title: "Other Notes", body: "mnemopi mnemopi mnemopi mentioned often." });

		const hits = await index.search("mnemopi");
		expect(hits[0]?.path).toBe("topics/mnemopi-backend.md");
	});

	test("snippet contains the matched token; related links are surfaced", async () => {
		await store.writeTopic({ title: "Vault", body: "Stores pages. See [[mnemopi]]." });
		const hits = await index.search("stores");
		expect(hits[0]?.snippet).toContain("Stores");
		expect(hits[0]?.related).toEqual(["mnemopi"]);
	});

	test("reflects writes without manual rebuild (store onChange invalidation)", async () => {
		await store.writeTopic({ title: "One", body: "alpha" });
		expect((await index.search("alpha")).length).toBe(1);
		await store.writeTopic({ title: "Two", body: "beta" });
		expect((await index.search("beta")).length).toBe(1);
		await store.deletePage("topics/one.md");
		expect((await index.search("alpha")).length).toBe(0);
	});
	test("search sees edits made directly in Obsidian", async () => {
		await store.writeTopic({ title: "One", body: "oldword" });
		expect((await index.search("oldword")).length).toBe(1);
		await Bun.write(join(dir, "topics/one.md"), `---
title: One
created: now
updated: now
---

newword
`);
		expect(await index.search("oldword")).toEqual([]);
		expect((await index.search("newword")).map(hit => hit.path)).toEqual(["topics/one.md"]);
	});

	test("does not index the generated index page", async () => {
		await store.writeTopic({ title: "Alpha", body: "x" });
		await rebuildIndex(store);
		expect((await index.search("wiki index")).map(hit => hit.path)).toEqual([]);
	});

	test("generated index ordering is locale-independent", async () => {
		await store.writeTopic({ title: "Upper", body: "x", tags: ["Zeta"] });
		await store.writeTopic({ title: "Lower", body: "x", tags: ["alpha"] });

		await rebuildIndex(store);
		const body = (await store.readPage(INDEX_FILE))?.body ?? "";
		expect(body.indexOf("## Zeta")).toBeLessThan(body.indexOf("## alpha"));
	});

	test("overlapping rebuilds serialize their scan and write", async () => {
		await store.writeTopic({ title: "A", body: "x" });
		const listPages = store.listPages.bind(store);
		let calls = 0;
		const gate = Promise.withResolvers<void>();
		const firstEntered = Promise.withResolvers<void>();
		store.listPages = async () => {
			calls++;
			if (calls === 1) {
				firstEntered.resolve();
				await gate.promise;
			}
			return listPages();
		};

		const first = rebuildIndex(store);
		await firstEntered;
		const second = rebuildIndex(store);
		await new Promise(resolve => setImmediate(resolve));
		expect(calls).toBe(1);

		gate.resolve();
		await Promise.all([first, second]);
		expect(calls).toBe(2);
	});

	test("stopword-only query matches nothing", async () => {
		await store.writeTopic({ title: "One", body: "the and for" });
		expect(await index.search("the and for")).toEqual([]);
	});

	test("inherited object-property names are searchable tokens, not stopwords", async () => {
		await store.writeTopic({ title: "Alpha", body: "The constructor runs." });
		await store.writeTopic({ title: "Beta", body: "Unrelated." });

		const hits = await index.search("constructor");
		expect(hits.map(hit => hit.path)).toEqual(["topics/alpha.md"]);
	});
});
