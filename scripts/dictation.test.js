const test = require('node:test');
const assert = require('node:assert/strict');
const { DictationTiming, summarize } = require('../src/main/services/dictation-timing');

test('timing separates clipboard fallback, live vs replay and pre-stop previews', () => {
    let now = 0;
    const trace = new DictationTiming('live', 'cold', () => now);
    now = 55;
    trace.ready();
    trace.text();
    now = 12400;
    trace.stop();
    now += 100;
    trace.text();
    const row = trace.finish(false);
    assert.deepEqual(row, { source: 'live', start: 'cold', length: 'long', readyMs: 55, firstTextMs: 0, copyMs: 100 });
    const report = summarize([row, ...Array.from({ length: 20 }, (_, i) => ({ ...row, source: 'simulated', pasteMs: i + 1 }))]);
    assert.equal(report['live/cold/long'].pasteMs, undefined);
    assert.deepEqual(report['simulated/cold/long'].pasteMs, { n: 20, p50: 10, p95: 19 });
});

test('capture sends a short speech tail after a full chunk, closes the mic and ignores silence', async () => {
    const { build } = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }));
    const bundle = await build({
        entryPoints: ['src/renderer/audio/vad.js'], bundle: true, write: false, format: 'cjs',
        plugins: [{ name: 'fake-vad', setup(api) {
            api.onResolve({ filter: /^@ricky0123\/vad-web$/ }, () => ({ path: 'vad', namespace: 'fake' }));
            api.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: `
                export const MicVAD = { new(options) {
                    window.feed = options.onFrameProcessed;
                    return {
                        async start() { this.stream = await options.getStream(); this.listening = true; },
                        async pause() { await options.pauseStream(this.stream); this.listening = false; }
                    };
                } };` }));
        } }],
    });
    const segments = [];
    let closed = false;
    const context = {
        module: { exports: {} },
        window: { api: { sendAudioSegment: payload => segments.push(payload), notifyAudioSessionStopped() {} } },
        navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() { closed = true; } }] }) } }
    };
    require('node:vm').runInNewContext(bundle.outputFiles[0].text, context);
    const vad = context.module.exports;
    await vad.initVAD();
    await vad.startListening(1);
    context.window.feed(1, new Float32Array(16000 * 30));
    context.window.feed(1, new Float32Array(1600).fill(0.5));
    await vad.stopListening(1);
    assert.equal(closed, true);
    assert.deepEqual(segments.map(s => [s.sequence, s.audioSeconds]), [[0, 30], [1, 0.1]]);
    const tail = new DataView(segments[1].buffer);
    assert.equal(tail.getInt16(44, true), 16383);
    assert.equal(tail.getInt16(44 + 3200, true), 0);
    await vad.startListening(2);
    context.window.feed(0, new Float32Array(8000));
    await vad.stopListening(2);
    assert.equal(segments.length, 2);
});

test('verbatim waits for ordered chunks; changed focus copies; late results cannot paste over a new take', async () => {
    const clipboard = [];
    const sent = [];
    const jobs = [];
    const history = [];
    let focus = 'editor';
    function stub(name, exports) {
        const id = require.resolve(`../src/main/services/${name}`);
        require.cache[id] = { id, loaded: true, exports };
    }
    stub('clipboard', {
        captureTarget: () => focus,
        autoPaste: async (text, target) => {
            clipboard.push(text);
            if (target !== focus) return false;
            sent.push(text);
            return true;
        }
    });
    stub('settings', { getSettings: () => ({ enhanceText: true }) });
    stub('account-client', { getProcessingContext: () => null });
    stub('history', { addHistoryEntry: entry => history.push(entry) });
    stub('pending-retry', { removeTempFile() {}, clearPendingRetry() {} });
    stub('logger', { info() {} });
    stub('rate-limiter', {});
    const state = require('../src/main/services/recording-state');
    const manager = require('../src/main/services/transcription-session-manager');
    manager.timings = [];
    manager.worker = { postMessage: job => jobs.push(structuredClone(job)) };
    async function take(verbatim) {
        const { sessionId } = state.toggleRecording();
        state.getCapture(sessionId).verbatim = verbatim;
        state.toggleRecording();
        for (const sequence of [0, 1]) await manager.handleSegment({ sessionId, sequence, segmentId: `${sequence}`, audioSeconds: 1, buffer: Buffer.alloc(8) });
        assert.equal(jobs.at(-2).payload.options.enhanceText, !verbatim);
        await manager.handleSessionStopped(sessionId);
        await manager.coordinator.handleSegmentResult(sessionId, 1, 'second', false);
        assert.ok(manager.coordinator.getSession(sessionId));
        return sessionId;
    }
    const one = await take(true);
    await manager.coordinator.handleSegmentResult(one, 0, 'first', false);
    assert.deepEqual(sent, ['first second']);
    assert.equal(jobs.some(job => job.type === 'refine-session'), false);
    const two = await take(false);
    await manager.coordinator.handleSegmentResult(two, 0, 'first', false);
    assert.equal(jobs.at(-1).type, 'refine-session');
    focus = 'chat';
    await manager.handleSessionRefined({ sessionId: two, refinedText: 'First, second.' });
    assert.deepEqual(clipboard, ['first second', 'First, second.']);
    const three = await take(true);
    state.toggleRecording();
    await manager.coordinator.handleSegmentResult(three, 0, 'late', false);
    assert.equal(history.at(-1).rawText, 'late second');
    assert.equal(clipboard.length, 2);
    assert.equal(sent.length, 1);
});
