const test = require('node:test');
const assert = require('node:assert/strict');

// Stub only the Electron and service edges; exercise the actual tray/shortcut lifecycle.
test('changing the toggle mid-take preserves verbatim ownership and retry restores focus', async () => {
    const keys = new Map();
    const warnings = [];
    const direct = 'CommandOrControl+Shift+Enter';
    const retry = 'CommandOrControl+Shift+,';
    let focus = 'editor';
    let retryTarget;
    const window = { isDestroyed: () => false, webContents: { send() {} } };
    const globalShortcut = {
        register(key, handler) {
            if (keys.has(key)) return false;
            keys.set(key, handler);
            return true;
        },
        isRegistered: key => keys.has(key),
        unregister: key => keys.delete(key),
        unregisterAll: () => keys.clear()
    };
    function stub(name, exports) {
        const id = require.resolve(name);
        require.cache[id] = { id, loaded: true, exports };
    }
    stub('electron', { globalShortcut });
    stub('../src/main/settings-window', {
        getSettingsWindow: () => ({ isDestroyed: () => false, isFocused: () => focus === 'settings' }),
        closeSettingsWindow: () => { if (focus === 'settings') focus = 'editor'; }
    });
    stub('../src/main/services/settings', { getSetting: () => 'F8' });
    stub('../src/main/services/logger', { info() {}, error() {}, warn: message => warnings.push(message) });
    stub('../src/main/services/processing-readiness', { ensureProcessingReady: () => true });
    stub('../src/main/services/pill-window', { showPillWindow() {} });
    stub('../src/main/services/clipboard', { captureTarget: async () => focus });
    stub('../src/main/services/retry-transcript', { retryAndPasteTranscript: async (_, { target }) => { retryTarget = await target; } });
    for (const service of ['history', 'groq', 'pending-retry']) stub(`../src/main/services/${service}`, {});
    const shortcuts = require('../src/main/shortcuts');
    const state = require('../src/main/services/recording-state');
    shortcuts.registerShortcuts(window);
    keys.get('F8')();
    assert.equal(shortcuts.updateHotkey(window, 'F9'), true);
    assert.equal(keys.has('F8'), false);
    assert.equal(shortcuts.updateHotkey(window, direct), false);
    keys.get(direct)();
    assert.equal(state.getCapture(1).verbatim, true);
    assert.equal(keys.has(direct), false);
    assert.equal(shortcuts.updateHotkey(window, direct), true);
    keys.get(direct)();
    assert.match(warnings.at(-1), /Verbatim stop shortcut/);
    keys.get(direct)();
    assert.equal(keys.has(direct), true);
    assert.equal(state.getRecordingState().isRecording, false);
    focus = 'settings';
    keys.get(retry)();
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(retryTarget, 'editor');
});
