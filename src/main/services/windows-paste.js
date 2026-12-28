const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

// Keep assembly loading off the stop path. Only commands and numeric HWND/PID tokens
// cross this pipe, never dictation or clipboard contents. EOF shuts down the child.
const program = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Target {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref Info info);
    [StructLayout(LayoutKind.Sequential)] struct Info {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int left, top, right, bottom;
    }
    public static string Read() {
        IntPtr hwnd = GetForegroundWindow();
        uint pid;
        uint tid = GetWindowThreadProcessId(hwnd, out pid);
        Info info = new Info();
        info.size = Marshal.SizeOf(info);
        if (tid == 0 || !GetGUIThreadInfo(tid, ref info) || info.active != hwnd || info.focus == IntPtr.Zero || info.menu != IntPtr.Zero) return "none";
        return pid + ":" + hwnd + ":" + info.focus;
    }
}
'@
[Console]::WriteLine('ready')
while ($null -ne ($line = [Console]::ReadLine())) {
    $target = [Target]::Read()
    if ($line -eq 'capture') { [Console]::WriteLine($target) }
    elseif ($line -eq 'probe') { [Console]::WriteLine('ok') }
    elseif ($target -ne 'none' -and $target -eq $line) {
        [System.Windows.Forms.SendKeys]::SendWait('^v')
        [Console]::WriteLine('sent')
    } else { [Console]::WriteLine('skipped') }
}`;

let child;
let ready = false;
const replies = [];

function close() {
    const previous = child;
    child = null;
    ready = false;
    previous?.kill();
    for (const reply of replies.splice(0)) reply(null);
}

function expectReply(timeout) {
    return new Promise(resolve => {
        const timer = setTimeout(close, timeout);
        replies.push(value => { clearTimeout(timer); resolve(value); });
    });
}

function warm() {
    if (child) return;
    const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', program],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child = proc;
    const failed = () => { if (child === proc) close(); };
    proc.once('error', failed);
    proc.once('exit', failed);
    proc.stdin.on('error', failed);
    createInterface({ input: proc.stdout }).on('line', line => {
        if (child !== proc) return;
        if (line === 'ready') ready = true;
        replies.shift()?.(line);
    });
    return expectReply(15000);
}

function request(command) {
    if (!ready) {
        // Never bind a delayed startup to whichever window happens to be active later.
        warm();
        return null;
    }
    const reply = expectReply(1000);
    child.stdin.write(`${command}\n`);
    return reply;
}

async function capture() {
    const token = await request('capture');
    return /^\d+:-?\d+:-?\d+$/.test(token) && !token.startsWith(`${process.pid}:`) ? token : null;
}

module.exports = {
    warm, close, capture,
    paste: async target => Boolean(target) && await request(target) === 'sent',
    probe: async () => {
        if (await request('probe') !== 'ok') throw new Error('Foreground helper unavailable');
    }
};
