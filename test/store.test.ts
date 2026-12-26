import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePage, serializePage, slugify, VaultStore } from "../src/vault/store";

let dir: string;
let store: VaultStore;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "vault-test-"));
	store = await VaultStore.open(dir);
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("frontmatter codec", () => {
	test("serialize → parse roundtrips all fields", () => {
		const meta = {
			title: 'He said "hi": a story',
			created: "2026-10-21T10:00:00.000Z",
			updated: "2026-10-21T11:00:00.000Z",
			tags: ["omp", "wiki, with comma"],
		};
		const page = parsePage("topics/x.md", serializePage(meta, "# Body\n\ntext\n"));
		expect(page.meta).toEqual(meta);
		expect(page.body).toBe("# Body\n\ntext\n");
	});

	test("parses Obsidian block-style arrays", () => {
		const raw = "---\ntitle: X\ntags:\n  - alpha\n  - beta\n---\n\nbody\n";
		const page = parsePage("topics/x.md", raw);
		expect(page.meta.tags).toEqual(["alpha", "beta"]);
		expect(page.body).toBe("body\n");
	});

	test("parses CRLF frontmatter", () => {
		const raw = "---\r\ntitle: X\r\ntags:\r\n  - alpha\r\n---\r\n\r\nbody\r\n";
		const page = parsePage("topics/x.md", raw);
		expect(page.meta.title).toBe("X");
		expect(page.meta.tags).toEqual(["alpha"]);
		expect(page.body).toBe("body\r\n");
	});

	test("a delimiter-looking line that is not a closing fence stays content", () => {
		const raw = "---\ntitle: X\n----\nbody\n";
		const page = parsePage("topics/x.md", raw);
		expect(page.meta.title).toBe("topics/x.md");
		expect(page.body).toBe(raw);
	});

	test("no frontmatter → whole file is body", () => {
		const page = parsePage("topics/x.md", "# Just markdown\n");
		expect(page.body).toBe("# Just markdown\n");
		expect(page.meta.title).toBe("topics/x.md");
	});

	test("ignores frontmatter keys this version does not own", () => {
		const raw = "---\ntitle: X\nsource: retain\nimportance: 4\ntags: [a]\n---\n\nbody\n";
		const page = parsePage("topics/x.md", raw);
		expect(page.meta.title).toBe("X");
		expect(page.meta.tags).toEqual(["a"]);
	});
});

describe("slugify", () => {
	test("normalizes to kebab-case", () => {
		expect(slugify("Omp Config: Memory!")).toBe("omp-config-memory");
		expect(slugify("  ---  ")).toBe("untitled");
	});

	test("does not leave a trailing dash at the 80-char truncation boundary", () => {
		expect(slugify(`${"a".repeat(79)} b`)).toBe("a".repeat(79));
	});
});

describe("open", () => {
	test("creates topics/ and an Obsidian vault marker", () => {
		expect(existsSync(join(dir, "topics"))).toBe(true);
		expect(existsSync(join(dir, ".obsidian", "app.json"))).toBe(true);
	});

	test("does not overwrite an existing Obsidian config", async () => {
		const config = join(dir, ".obsidian", "app.json");
		await Bun.write(config, '{"legacyEditor":true}\n');
		await VaultStore.open(dir);
		expect(await readFile(config, "utf8")).toBe('{"legacyEditor":true}\n');
	});
});

describe("writeTopic", () => {
	test("creates one page per concept with frontmatter", async () => {
		const at = new Date("2026-10-21T10:00:00.000Z");
		const result = await store.writeTopic({ title: "Omp Config", body: "Settings live in config.yml.", tags: ["omp"] }, at);
		expect(result).toEqual({ path: "topics/omp-config.md", slug: "omp-config", created: true, changed: true });

		const page = await store.readPage(result.path);
		expect(page?.meta.title).toBe("Omp Config");
		expect(page?.meta.created).toBe(at.toISOString());
		expect(page?.meta.updated).toBe(at.toISOString());
		expect(page?.meta.tags).toEqual(["omp"]);
		expect(page?.body).toBe("Settings live in config.yml.\n");
	});

	test("rewriting a title replaces the body in place and keeps created", async () => {
		const first = new Date("2026-10-21T10:00:00.000Z");
		const later = new Date("2026-10-22T10:00:00.000Z");
		await store.writeTopic({ title: "Omp Config", body: "First draft.", tags: ["omp"] }, first);
		const second = await store.writeTopic({ title: "Omp Config", body: "Consolidated page body.", tags: ["config"] }, later);

		expect(second).toEqual({ path: "topics/omp-config.md", slug: "omp-config", created: false, changed: true });
		const page = await store.readPage(second.path);
		expect(page?.body).toBe("Consolidated page body.\n");
		expect(page?.meta.created).toBe(first.toISOString());
		expect(page?.meta.updated).toBe(later.toISOString());
		expect(page?.meta.tags).toEqual(["config", "omp"]);
		expect((await store.listPages()).filter(path => path.startsWith("topics/"))).toHaveLength(1);
	});

	test("identical re-write is a no-op", async () => {
		await store.writeTopic({ title: "Omp Config", body: "Same body.", tags: ["omp"] });
		const before = await readFile(join(dir, "topics/omp-config.md"), "utf8");
		const again = await store.writeTopic({ title: "Omp Config", body: "  Same body.  ", tags: ["omp"] });

		expect(again.changed).toBe(false);
		expect(await readFile(join(dir, "topics/omp-config.md"), "utf8")).toBe(before);
	});

	test("an empty body roundtrips as an idempotent no-op", async () => {
		const created = await store.writeTopic({ title: "Empty", body: "   " });
		expect((await store.readPage(created.path))?.body).toBe("");
		const before = await readFile(join(dir, created.path), "utf8");
		const again = await store.writeTopic({ title: "Empty", body: "" });

		expect(again.changed).toBe(false);
		expect(await readFile(join(dir, created.path), "utf8")).toBe(before);
	});

	test("titles differing only in punctuation share a page", async () => {
		await store.writeTopic({ title: "OMP Config!", body: "One." });
		const other = await store.writeTopic({ title: "omp  config", body: "Two." });
		expect(other.path).toBe("topics/omp-config.md");
		expect(await store.listPages()).toEqual(["topics/omp-config.md"]);
	});
});

describe("safety", () => {
	test("rejects paths escaping the vault", async () => {
		await expect(store.readPage("../../etc/passwd")).rejects.toThrow("escapes vault");
		await expect(store.writePage("../evil.md", { title: "x", created: "", updated: "" }, "x")).rejects.toThrow("escapes vault");
	});
	test("rejects symlinked files and directories that escape the vault", async () => {
		const outside = await mkdtemp(join(tmpdir(), "vault-outside-"));
		try {
			await Bun.write(join(outside, "secret.md"), "outside secret");
			await Bun.write(join(outside, "marker"), "keep");
			await symlink(join(outside, "secret.md"), join(dir, "topics", "linked.md"));
			await symlink(outside, join(dir, "linked-dir"));
			await expect(store.readPage("topics/linked.md")).rejects.toThrow("escapes vault");
			await expect(store.writePage("linked-dir/evil.md", { title: "x", created: "", updated: "" }, "x")).rejects.toThrow("escapes vault");
			await expect(store.writePage("linked-dir/new-dir/evil.md", { title: "x", created: "", updated: "" }, "x")).rejects.toThrow(
				"escapes vault",
			);
			expect(existsSync(join(outside, "new-dir"))).toBe(false);
			await expect(store.deletePage("topics/linked.md")).rejects.toThrow("escapes vault");
			expect(await readFile(join(outside, "secret.md"), "utf8")).toBe("outside secret");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	test("listPages skips dotfiles and non-markdown", async () => {
		await store.writeTopic({ title: "A", body: "body a" });
		await Bun.write(join(dir, "notes.txt"), "not a page");
		expect(await store.listPages()).toEqual(["topics/a.md"]);
	});

	test("deletePage reports existence", async () => {
		await store.writeTopic({ title: "Gone", body: "x" });
		expect(await store.deletePage("topics/gone.md")).toBe(true);
		expect(await store.deletePage("topics/gone.md")).toBe(false);
	});
});
