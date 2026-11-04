/**
 * Wiki tool names — one explicit surface, no aliases. The agent touches the
 * vault only through these calls; nothing runs on its behalf at prompt time.
 */
export const TOOL_WRITE = "wiki_write";
export const TOOL_READ = "wiki_read";
export const TOOL_SEARCH = "wiki_search";
export const TOOL_BACKLINKS = "wiki_backlinks";
