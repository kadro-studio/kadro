// What Simple mode shows and hides, in one place. Only types are imported, so any store or component may use it.
import type { LeftTab, Tool } from '../store/editor';

/** Timeline tools with a button of their own; another tool gets one only while it is in use. */
export const SIMPLE_TOOLS: readonly Tool[] = ['select', 'razor'];

/** Side tabs that stand in the menu at the rail's bottom. */
export const SIMPLE_MORE_TABS: readonly LeftTab[] = ['mods', 'workshop'];

/** Timeline toolbar buttons (their ids in Timeline.tsx) that stand in the menu at its end. */
export const SIMPLE_MORE_TOOLBAR: readonly string[] = ['marker', 'snap', 'link', 'tracks'];

/** Commands the command palette leaves out (their ids in keymap.ts); their keys still work. */
export const SIMPLE_HIDDEN_COMMANDS: ReadonlySet<string> = new Set(['toolForward', 'toolRipple', 'toolRoll', 'toolSlip', 'toolSlide']);

/** Inspector sections (the ids of their <Section>) that start closed until the user opens them. */
export const SIMPLE_CLOSED_SECTIONS: ReadonlySet<string> = new Set(['effects', 'color', 'filter', 'crop', 'dynamic', 'beat', 'animation', 'transition']);
