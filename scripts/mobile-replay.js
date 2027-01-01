// Run with a local playwright-core installation and CHROME_PATH. Never opens a server.
const { chromium } = require('playwright-core');
const { build } = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }));
const assert = require('node:assert/strict');
const path = require('node:path');

// Keep the actual screen, pipeline, storage and recorder controller. Only OS and service edges are fakes.
const native = `
  import { useEffect } from 'react';
  const s = window.sim;
  const recorder = {
    uri: null, prepareToRecordAsync: async () => {},
    record() {
      s.opens++; s.listening = true;
      s.duration = s.nextDuration ?? 620;
      s.nextDuration = null;
      this.uri = 'file:///cache/Audio/recording-' + s.opens + '.m4a';
    },
    stop: async () => { s.listening = false; },
    getStatus() { return { durationMillis: s.duration ?? 620, isRecording: s.listening, url: this.uri }; }
  };
  export const useAudioRecorder = () => recorder, useAudioRecorderState = () => recorder.getStatus();
  export const useFocusEffect = effect => useEffect(effect, [effect]);
  export const RecordingPresets = { HIGH_QUALITY: {} }, IOSOutputFormat = {}, AudioQuality = {};
  export const requestRecordingPermissionsAsync = async () => ({granted: s.granted, canAskAgain: true});
  export const setAudioModeAsync = async mode => { if (mode.allowsBackgroundRecording) throw Error('Background capture'); };
  export const getAccountSession = async () => null, getGroqApiKey = async () => 'offline';
  export const getAccountSnapshot = async () => null, loadAppSettings = async () => ({ enhanceText: true });
  export const addToHistory = async entry => s.history.push(entry);
  export const getItemAsync = async key => s.storage[key], setItemAsync = async (key,value) => {
    if (s.failSave && JSON.parse(value).lastError) throw Error('Write failed');
    s.storage[key] = value;
  };
  export const deleteItemAsync = async key => delete s.storage[key];
  export const setStringAsync = async value => { s.clipboard = value; return true; };
  export const NotificationFeedbackType = {}, ImpactFeedbackStyle = {}, notificationAsync = async () => {}, impactAsync = async () => {};
  export const Paths = { cache: {uri: 'file:///cache/'}, document: {} };
  export class Directory { uri = 'file:///documents/audio-imports'; }
  export class File { constructor(uri) { this.uri = uri; } exists = true; delete() { s.deleted.push(this.uri); } }
  export const mobileProvider = {
    async transcribeSegment() { s.sends++; if (s.offline) throw Error('Offline'); return 'send the cut on friday'; },
    async refineTranscript() { s.polishes++; return 'Send the cut on Friday.'; }
  };
`;

async function replay() {
    const root = path.resolve('apps/mobile');
    const bundle = await build({
        stdin: { contents: `import { createRoot } from 'react-dom/client'; import Screen from './app/index';
          const root = createRoot(document.getElementById('root'));
          window.mount = () => root.render(<Screen key={++window.sim.mounts} />); window.mount();`, resolveDir: root, loader: 'jsx' },
        absWorkingDir: root, bundle: true, write: false, jsx: 'automatic', loader: { '.js': 'jsx' },
        define: { 'process.env.NODE_ENV': '"production"', 'process.env.EXPO_OS': '"android"', __DEV__: 'false', global: 'globalThis' },
        resolveExtensions: ['.web.js', '.js', '.tsx', '.ts', '.json'],
        plugins: [{ name: 'offline', setup(api) {
            api.onResolve({ filter: /^(expo-|.*\/(mobile-provider|account-client|secure-storage|history-storage|settings-storage)$)/ }, () => ({ path: 'native', namespace: 'mock' }));
            api.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: native, resolveDir: root }));
            api.onResolve({ filter: /^react-native$/ }, () => ({ path: 'rn', namespace: 'rn' }));
            api.onLoad({ filter: /.*/, namespace: 'rn' }, () => ({ resolveDir: root, contents: `
              export * from 'react-native-web';
              export const Platform = { OS:'android', select: options => options.android ?? options.default };
              export const AppState = { currentState:'active', addEventListener(type,fn) { window.interrupt = fn; return { remove(){} }; } };
            ` }));
        } }],
    });
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    try {
        const page = await browser.newPage({ viewport: { width: 390, height: 760 }, colorScheme: 'dark' });
        await page.route('**/*', route => route.abort());
        page.on('pageerror', error => console.error(error.stack));
        page.setDefaultTimeout(15000);
        await page.setContent('<style>body{margin:0}#root{display:flex;height:100vh}</style><div id="root"></div>');
        await page.evaluate(() => { window.sim = { opens: 0, sends: 0, polishes: 0, mounts: 0, deleted: [], history: [], storage: {} }; });
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        const click = label => page.getByText(label, { exact: true }).click();
        const see = label => page.getByText(label, { exact: true }).waitFor();
        const state = () => page.evaluate(() => window.sim);
        const shot = async name => {
            if (process.env.EVIDENCE_DIR) await page.screenshot({ path: path.join(process.env.EVIDENCE_DIR, `mobile-${name}.png`) });
        };
        await click('TAP TO RECORD');
        await see('Microphone blocked');
        assert.equal((await state()).opens, 0);
        await page.evaluate(() => { window.sim.granted = true; });
        await click('RETRY');
        await see('STOP AND COPY');
        await shot('recording');
        await click('STOP AND COPY');
        await see('Polished text copied');
        assert.equal((await state()).clipboard, 'Send the cut on Friday.');
        await shot('result');
        await click('Verbatim');
        await click('COPY VERBATIM');
        assert.equal((await state()).clipboard, 'send the cut on friday');
        await click('RECORD AGAIN');
        await see('STOP AND COPY');
        await page.evaluate(() => window.interrupt('background'));
        await see('TRANSCRIBE SAVED TAKE');
        assert.equal((await state()).listening, false);
        assert.equal((await state()).sends, 1);
        await page.evaluate(() => { window.sim.offline = true; window.mount(); });
        await see('TRANSCRIBE SAVED TAKE');
        await shot('recovery');
        await click('TRANSCRIBE SAVED TAKE');
        await see('Offline');
        await page.evaluate(() => { window.sim.failSave = true; });
        await click('TRANSCRIBE SAVED TAKE');
        await see('Offline Storage unavailable. Retry before closing Koe.');
        await page.evaluate(() => { window.sim.offline = false; window.sim.failSave = false; });
        await click('TRANSCRIBE SAVED TAKE');
        await see('Polished text copied');
        await click('RECORD AGAIN');
        await click('STOP · VERBATIM');
        await see('Transcript copied');
        await click('RECORD AGAIN');
        await see('STOP AND COPY');
        await click('CANCEL');
        await see('TAP TO RECORD');
        assert.equal((await state()).listening, false);
        const result = await state();
        assert.equal(result.polishes, 2);
        assert.equal(result.history.length, 3);
        assert.equal(result.sends, 5);
        assert.equal(result.storage.koe_mobile_retry_state_v1, undefined);
        assert.equal(new Set(result.deleted).size, 4);
        await page.evaluate(() => { window.sim.nextDuration = 30100; });
        await click('TAP TO RECORD');
        await page.waitForFunction(() => window.sim.storage.koe_mobile_retry_state_v1 && window.sim.listening);
        await see('STOP AND COPY');
        assert.equal((await state()).sends, result.sends);
        await click('STOP · VERBATIM');
        await see('Transcript copied');
        const rolled = await state();
        assert.equal(rolled.sends, result.sends + 2);
        assert.equal(rolled.storage.koe_mobile_retry_state_v1, undefined);
        assert.equal(rolled.clipboard, 'send the cut on friday send the cut on friday');
        console.log('PASS: permission, short take, polished + verbatim copy, interruption, remount, offline + storage failure, retry, verbatim stop, cancel, audio cleanup, rolling checkpoint');
    } finally {
        await browser.close();
    }
}
replay().catch(error => { console.error(error); process.exitCode = 1; });
