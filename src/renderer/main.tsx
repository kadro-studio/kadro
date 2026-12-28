import '@fontsource-variable/inter';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { setLang, t } from './i18n';
import * as actions from './store/actions';
import * as editor from './store/editor';
import * as media from './store/media';
import * as enhance from './store/enhance';
import * as prefsStore from './store/prefs';
import * as tools from './store/tools';
import * as dynamic from './store/dynamic';
import { player } from './engine/player';
import { runExport } from './engine/exporter';
import { Compositor } from './engine/gl';
import * as fxRegistry from './engine/fx/registry';
import { fxThumbnail } from './engine/fx/thumbs';
import * as mods from './store/mods';
import * as aiTasks from './ai/tasks';
import { aiDevice } from './ai/client';
import './styles.css';
import './batch-b.css';
import './styles/start.css';
import './styles/inspector.css';
import './styles/timeline.css';
import './styles/panels.css';
import './styles/export.css';
import { applyTheme } from './store/theme';
import { usePrefs } from './store/prefs';
import { loadUserFonts } from './store/userFonts';
import * as presets from './store/presets';
import * as userFonts from './store/userFonts';
import * as keymap from './keymap';
import * as templates from './store/templates';
import * as workshopStore from './store/workshop';
import * as beats from './store/beats';
import * as weakPc from './store/weakpc';
import * as safeZones from './store/safezones';
import * as precheck from './store/precheck';
import { runCommand, commandState } from './commands';
import * as rhythm from './core/rhythm';
import * as speedMath from './core/speed';
import * as speedStore from './store/speed';

applyTheme(usePrefs.getState().theme);
{
  // A keymap saved by an older version can hold the palette's key (Ctrl+K) for another command; saved only when it did.
  const saved = usePrefs.getState().keymap;
  const cleaned = keymap.cleanPaletteKeys(saved);
  if (cleaned !== saved) usePrefs.setState({ keymap: cleaned });
}
void loadUserFonts();
editor.loadProject(actions.freshProject(t('top.untitled')), null);
// Music gets its beat grid in the background as soon as something follows the beat.
beats.watchBeats();

// Automation/debug handle (used by scripts/smoke.mjs and handy in DevTools).
(window as unknown as { __vr: unknown }).__vr = { ...actions, ...editor, ...media, ...enhance, ...prefsStore, ...tools, ...dynamic, ...presets, ...userFonts, ...keymap, ...beats, ...speedStore, ...weakPc, ...safeZones, ...precheck, runCommand, commandState, rhythm, speedMath, player, runExport, setLang, Compositor };
(window as unknown as { __vrFx: unknown }).__vrFx = { ...fxRegistry, fxThumbnail };
(window as unknown as { __vrMods: unknown }).__vrMods = mods;
(window as unknown as { __vrAi: unknown }).__vrAi = { ...aiTasks, aiDevice };
(window as unknown as { __vrTpl: unknown }).__vrTpl = templates;
(window as unknown as { __vrWs: unknown }).__vrWs = workshopStore;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
