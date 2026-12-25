// The form in which a query and the texts it is looked for in are compared (the command palette, the Shortcuts window).

/** Lowercase, ё = е, and one apostrophe: the texts write ’ (U+2019), a keyboard types ' or ʼ (U+02BC) or `. */
export const searchNorm = (s: string): string => s.toLowerCase().replace(/ё/g, 'е').replace(/[\u2019\u02BC\u2018`]/g, "'");
