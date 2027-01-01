const { clipboard } = require('electron');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const windows = require('./windows-paste');
const logger = require('./logger');

const run = promisify(execFile);
const macTarget = `tell application "System Events"
    set frontApp to first application process whose frontmost is true
    set token to (unix id of frontApp as text) & ":" & (id of front window of frontApp as text)`;

function writeToClipboard(text) {
    clipboard.writeText(String(text || ''));
}

async function captureTarget() {
    try {
        if (process.platform === 'win32') return await windows.capture();
        const mac = process.platform === 'darwin';
        const { stdout } = mac
            ? await run('osascript', ['-e', `${macTarget}\nreturn token\nend tell`], { timeout: 1200 })
            : await run('xdotool', ['getactivewindow'], { timeout: 1200 });
        const token = stdout.trim();
        return (mac ? /^\d+:\d+$/ : /^\d+$/).test(token) ? token : null;
    } catch {
        return null;
    }
}

async function sendPaste(target) {
    if (!target) return false;
    if (process.platform === 'win32') return windows.paste(target);
    if (process.platform === 'darwin') {
        const { stdout } = await run('osascript', ['-e', `${macTarget}
            if token is not "${target}" then return "skipped"
            keystroke "v" using command down
            return "sent"
        end tell`], { timeout: 2000 });
        return stdout.trim() === 'sent';
    }
    if (await captureTarget() !== target) return false;
    await run('xdotool', ['key', '--window', target, 'ctrl+v'], { timeout: 2000 });
    return true;
}

let pasteQueue = Promise.resolve();
function autoPaste(text, target) {
    pasteQueue = pasteQueue.then(async () => {
        writeToClipboard(text);
        return sendPaste(await target);
    }).catch(() => {
        logger.warn('[AutoPaste] Paste unavailable; use the saved transcript.');
        return false;
    });
    return pasteQueue;
}

module.exports = { writeToClipboard, captureTarget, autoPaste };
