/** Whether the changelog contains the exact release heading and notes. */
export function hasRelease(text: string, version: string): boolean;
/** Release versions with substantive notes in source order. */
export function releaseSections(text: string): string[];
