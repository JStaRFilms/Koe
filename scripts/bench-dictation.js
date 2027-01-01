// Offline control-path replay. No microphone, provider, clipboard writes or key events.
const { execFileSync } = require('node:child_process');
const { DictationTiming, summarize } = require('../src/main/services/dictation-timing');

async function main() {
    const baseline = process.argv.includes('--baseline');
    const direct = process.argv.includes('--verbatim');
    const count = Number(process.env.KOE_SAMPLES || 20);
    const rows = [];
    const overhead = [];
    const helper = baseline ? null : require('../src/main/services/windows-paste');
    if (helper) await helper.warm();
    for (let i = 0; i < count; i++) {
        for (const seconds of [3, 32]) {
            for (const cold of [true, false]) {
                // Fixed synthetic mic, provider and polish times isolate the measured OS overhead.
                let clock = 0;
                const trace = new DictationTiming('simulated', cold ? 'cold' : 'warm', () => clock);
                clock += cold ? 260 : 65;
                trace.ready();
                clock += seconds * 1000;
                if (seconds > 30) trace.text();
                trace.stop();
                clock += seconds > 30 ? 190 : 230;
                trace.text();
                if (!direct) clock += 280;
                const start = performance.now();
                if (baseline) {
                    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
                        'Add-Type -AssemblyName System.Windows.Forms'], { windowsHide: true });
                } else {
                    await helper.probe();
                }
                const ms = performance.now() - start;
                overhead.push({ source: 'measured', start: 'shell', length: 'all', pasteMs: ms });
                clock += ms;
                rows.push(trace.finish(true));
            }
        }
    }
    console.log(JSON.stringify({ baseline, direct, ...summarize([...rows, ...overhead]) }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
    if (!process.argv.includes('--baseline')) require('../src/main/services/windows-paste').close();
});
