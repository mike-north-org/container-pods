/** Reject paths with glob syntax or newlines before passing them to lychee. */
export function validateMarkdownPaths(paths: string[]): void;
/** List tracked Markdown paths relative to the checkout. */
export function markdownFiles(root: string): string[];
