/// <reference lib="webworker" />
// Beat analysis off the interface thread; client: analyzeSound() in store/beats.ts.
// Only types are exported: Vite builds workers as IIFE bundles, which cannot export.
import { analyzeBeats, type BeatAnalysis } from '../core/beats';

declare const self: DedicatedWorkerGlobalScope;

/** One sound to analyse; its samples are moved here, not copied. */
export interface BeatJob {
  id: number;
  pcm: Float32Array;
  rate: number;
}

/** The whole analysis (every field analyzeBeats gives), or why it failed. */
export type BeatReply = { id: number; analysis: BeatAnalysis } | { id: number; error: string };

self.onmessage = (ev: MessageEvent<BeatJob>) => {
  const { id, pcm, rate } = ev.data;
  let reply: BeatReply;
  try {
    reply = { id, analysis: analyzeBeats(pcm, rate) };
  } catch (e) {
    reply = { id, error: e instanceof Error ? e.message : String(e) };
  }
  self.postMessage(reply);
};
