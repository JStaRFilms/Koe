// After vite build: Chromium fake microphone + actual renderer/VAD. No server or provider.
const { chromium } = require('playwright-core');
const { summarize } = require('../src/main/services/dictation-timing');
const path = require('node:path');

async function measure() {
    const browser = await chromium.launch({
        executablePath: process.env.CHROME_PATH,
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']
    });
    const rows = [];
    try {
        const page = await browser.newPage();
        page.on('console', message => { if (message.type() === 'error') console.error(message.text()); });
        await page.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.hostname === 'fonts.googleapis.com') return route.fulfill({ contentType: 'text/css', body: '' });
            if (url.origin !== 'https://koe.invalid') return route.abort();
            return route.fulfill({ path: path.join('dist/renderer', url.pathname) });
        });
        await page.addInitScript(worklet => {
            // Worklet fetches can bypass page routing. Load the same packaged bytes locally.
            const load = AudioWorklet.prototype.addModule;
            AudioWorklet.prototype.addModule = function () {
                const url = URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' }));
                return load.call(this, url).finally(() => URL.revokeObjectURL(url));
            };
            window.api = {
                isPackaged: () => false, onAnimateIn() {}, getSettings: () => ({}),
                log: message => { if (/VAD init error|Start recording error|failed:/i.test(message)) { window.failure = message; console.error(message); } },
                onRecordingToggle: callback => { window.toggle = callback; },
                notifyRecorderState: (id, ready) => window.started(ready),
                notifyAudioSessionStopped: () => window.stopped(),
                sendAudioSegment() {}
            };
        }, require('node:fs').readFileSync('dist/renderer/assets/vad/vad.worklet.bundle.min.js', 'utf8'));
        for (let i = 0; i < Number(process.env.KOE_SAMPLES || 20); i++) {
            await page.goto('https://koe.invalid/index.html');
            await page.waitForFunction(() => window.toggle || window.failure);
            for (const start of ['cold', 'warm']) {
                const readyMs = await page.evaluate(async sessionId => {
                    const ready = new Promise(resolve => { window.started = resolve; });
                    const closed = new Promise(resolve => { window.stopped = resolve; });
                    const t = performance.now();
                    window.toggle({ isRecording: true, sessionId });
                    if (!await ready) {
                        await new Promise(resolve => setTimeout(resolve, 0));
                        throw Error(window.failure || 'Microphone start failed');
                    }
                    const elapsed = performance.now() - t;
                    window.toggle({ isRecording: false, sessionId });
                    await closed;
                    return elapsed;
                }, rows.length + 1);
                rows.push({ source: 'chromium-fake-mic', start, length: 'start-only', readyMs });
            }
        }
        console.log(JSON.stringify(summarize(rows)));
    } finally {
        await browser.close();
    }
}
measure().catch(error => { console.error(error); process.exitCode = 1; });
