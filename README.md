# omp-memory-obsidian

An Obsidian **wiki** for [omp](https://omp.sh): the agent maintains a vault of one-concept-per-page markdown notes linked with `[[wikilinks]]`, plus an index page it regenerates from them. You read and edit the same files in Obsidian; the agent touches them only when it calls a wiki tool.

The package name is historical. The wire protocol is a wiki, not a memory store: there is no prompt-time injection, no turn-cadence extraction, and no daily log — an agent that wants something written says so, and a page that already exists is rewritten (consolidated) rather than appended to.

## Tools

| Tool | Effect |
|---|---|
| `wiki_write` | Create or replace `topics/<slug>.md` (slug from the title). Same title again updates in place: body replaced, `created` kept, tags merged, `INDEX.md` regenerated. An identical re-write is a no-op. |
| `wiki_read` | Read a page by concept title (`"omp config"`) or path (`"topics/omp-config.md"`, `"INDEX.md"`). Missing pages are reported explicitly. |
| `wiki_search` | Ranked full-text search over topic pages, with snippets and the `[[links]]` each hit points at. |
| `wiki_backlinks` | Pages whose body links `[[page]]` — the wiki's inbound structure. |
| `/vault` | `stats`, `path`, `reindex` (rebuild the search index and `INDEX.md`). |

No other hooks are installed: the extension registers these tools and the command, and nothing else runs on your behalf.

## Vault layout

```
<vault>/
  INDEX.md              # generated map of content, grouped by first tag
  topics/<slug>.md      # one page per concept
  .obsidian/            # created on first use so Obsidian opens the folder as a vault
```

Pages carry minimal YAML frontmatter (`title`, `created`, `updated`, `tags`). Hand edits in Obsidian parse fine — including block-style tag lists — and unknown frontmatter keys are ignored, so pages written by other tools keep working. Writes are atomic and serialized per path, so concurrent omp sessions cannot interleave a page.

`INDEX.md` is derived: it is regenerated from `topics/` after every write, skipped when nothing changed, and never edited by the agent. `wiki_search` indexes `topics/` only.

## Install

Published/development install into omp's plugin dir:

```sh
omp plugin install omp-memory-obsidian        # once published
```

Local development — point omp at the working tree (the `omp.extensions` manifest in package.json declares the entry):

```yaml
# ~/.omp/agent/config.yml
extensions:
  - ~/workspace/omp-memory-obsidian
```

Then open the vault in Obsidian: **Open folder as vault** → the vault root below.

## Configuration (env vars)

| Var | Meaning |
|---|---|
| `OMP_MEMORY_VAULT` | Vault root. The name predates the wiki reframe and is kept so existing vaults are not orphaned. |
| `OMP_MEMORY_WINDOWS_USER` | Windows profile name for the WSL default root, when it differs from the Linux user. |

Vault root resolution: `OMP_MEMORY_VAULT` → `<cwd>/.omp/agent-wiki-vault` if it exists (per-project vault) → platform default.

Platform default:

- **Native Windows** → `%USERPROFILE%\Documents\agent-wiki-vault`
- **WSL** → `C:\Users\<user>\Documents\agent-wiki-vault` (via `/mnt/c`, so Windows-side Obsidian opens it as a normal vault). If `/mnt/c` or the profile isn't reachable, it falls back to the Linux home.
- **Linux/macOS** → `~/.omp/agent/agent-wiki-vault`

Existing vaults are never moved — this only selects the default for a fresh root.

## Develop

```sh
bun install
bun test          # vault engine, wiki index/backlinks, search
bun run typecheck
bun run smoke     # end-to-end: drives the registered tool handlers on a temp vault
```

`bun run smoke` is the acceptance probe: it registers the extension through a stub `ExtensionAPI`, asserts the tool set is exactly `wiki_write`/`wiki_read`/`wiki_search`/`wiki_backlinks` with zero event hooks, writes two linked notes, checks search and backlinks resolve, and proves identical re-writes leave the vault byte-identical.

## License

[PolyForm Noncommercial 1.0.0](./LICENSE) — free for personal use, research, hobby projects, education, charities, and government; commercial use is not permitted. Required Notice: Copyright 2026 hung hoang (https://github.com/anhhung04).
