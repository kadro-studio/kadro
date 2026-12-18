// Messages between the UI and the AI worker.

export interface AsrChunk {
  text: string;
  /** Seconds from the start of the audio passed in. */
  start: number;
  end: number;
}

/** The sound Whisper is given: mono samples at 16 kHz (main/media.ts readPcm). */
export const ASR_SAMPLE_RATE = 16000;
/**
 * How the worker has transformers.js read a long sound (its chunk_length_s and stride_length_s): windows of
 * 30 s, each sharing 2 × 5 s with the next. ai/captions.ts finds the seams of these windows.
 */
export const ASR_CHUNK_SECONDS = 30;
export const ASR_STRIDE_SECONDS = 5;

export type AiRequest =
  | { id: number; type: 'init'; ortBase: string }
  | { id: number; type: 'asr'; audio: Float32Array; model: string; language: string }
  | { id: number; type: 'matte'; rgba: Uint8Array; width: number; height: number; model: string };

export type AiResponse =
  | { id: number; type: 'progress'; stage: 'download' | 'run'; progress: number; file?: string; loaded?: number; total?: number }
  | { id: number; type: 'result'; result: unknown }
  | { id: number; type: 'error'; error: string }
  /** Worker asks the UI thread (which can reach the disk cache) for a model file. */
  | { id: number; type: 'cache'; hid: number; op: 'get' | 'put'; url: string; data?: Uint8Array };

/** UI thread's reply to a cache request. */
export interface CacheReply {
  type: 'cacheReply';
  hid: number;
  data: Uint8Array | null;
}

export interface AiProgress {
  stage: 'download' | 'run' | 'frames';
  /** 0..1 */
  progress: number;
  file?: string;
}

export const ASR_MODELS = [
  { id: 'onnx-community/whisper-tiny', size: 40, key: 'ai.model.tiny' },
  { id: 'onnx-community/whisper-base', size: 80, key: 'ai.model.base' },
  { id: 'onnx-community/whisper-small', size: 250, key: 'ai.model.small' },
] as const;

export const MATTE_MODEL = { id: 'Xenova/modnet', size: 25 };

/**
 * Every language the bundled Whisper (transformers.js 4.3.1, its WHISPER_LANGUAGES) can be told to
 * transcribe, in its order: [ISO 639 code, the name the worker passes as `language`]. Whisper itself
 * detects nothing here: a missing language is decoded as English, so a run always names one.
 */
export const WHISPER_LANGUAGES: readonly (readonly [code: string, name: string])[] = [
  ['en', 'english'], ['zh', 'chinese'], ['de', 'german'], ['es', 'spanish'], ['ru', 'russian'], ['ko', 'korean'],
  ['fr', 'french'], ['ja', 'japanese'], ['pt', 'portuguese'], ['tr', 'turkish'], ['pl', 'polish'], ['ca', 'catalan'],
  ['nl', 'dutch'], ['ar', 'arabic'], ['sv', 'swedish'], ['it', 'italian'], ['id', 'indonesian'], ['hi', 'hindi'],
  ['fi', 'finnish'], ['vi', 'vietnamese'], ['he', 'hebrew'], ['uk', 'ukrainian'], ['el', 'greek'], ['ms', 'malay'],
  ['cs', 'czech'], ['ro', 'romanian'], ['da', 'danish'], ['hu', 'hungarian'], ['ta', 'tamil'], ['no', 'norwegian'],
  ['th', 'thai'], ['ur', 'urdu'], ['hr', 'croatian'], ['bg', 'bulgarian'], ['lt', 'lithuanian'], ['la', 'latin'],
  ['mi', 'maori'], ['ml', 'malayalam'], ['cy', 'welsh'], ['sk', 'slovak'], ['te', 'telugu'], ['fa', 'persian'],
  ['lv', 'latvian'], ['bn', 'bengali'], ['sr', 'serbian'], ['az', 'azerbaijani'], ['sl', 'slovenian'],
  ['kn', 'kannada'], ['et', 'estonian'], ['mk', 'macedonian'], ['br', 'breton'], ['eu', 'basque'],
  ['is', 'icelandic'], ['hy', 'armenian'], ['ne', 'nepali'], ['mn', 'mongolian'], ['bs', 'bosnian'],
  ['kk', 'kazakh'], ['sq', 'albanian'], ['sw', 'swahili'], ['gl', 'galician'], ['mr', 'marathi'], ['pa', 'punjabi'],
  ['si', 'sinhala'], ['km', 'khmer'], ['sn', 'shona'], ['yo', 'yoruba'], ['so', 'somali'], ['af', 'afrikaans'],
  ['oc', 'occitan'], ['ka', 'georgian'], ['be', 'belarusian'], ['tg', 'tajik'], ['sd', 'sindhi'], ['gu', 'gujarati'],
  ['am', 'amharic'], ['yi', 'yiddish'], ['lo', 'lao'], ['uz', 'uzbek'], ['fo', 'faroese'], ['ht', 'haitian creole'],
  ['ps', 'pashto'], ['tk', 'turkmen'], ['nn', 'nynorsk'], ['mt', 'maltese'], ['sa', 'sanskrit'],
  ['lb', 'luxembourgish'], ['my', 'myanmar'], ['bo', 'tibetan'], ['tl', 'tagalog'], ['mg', 'malagasy'],
  ['as', 'assamese'], ['tt', 'tatar'], ['haw', 'hawaiian'], ['ln', 'lingala'], ['ha', 'hausa'], ['ba', 'bashkir'],
  ['jw', 'javanese'], ['su', 'sundanese'],
];
