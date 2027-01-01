// Monotonic, process-local timings only. Never include audio, text, window IDs or credentials.
function summarize(rows) {
    const groups = {};
    for (const row of rows) {
        const key = `${row.source}/${row.start}/${row.length}`;
        (groups[key] ??= []).push(row);
    }
    return Object.fromEntries(Object.entries(groups).map(([key, samples]) => {
        const metrics = {};
        for (const field of ['readyMs', 'firstTextMs', 'pasteMs', 'copyMs']) {
            const values = samples.map(row => row[field]).filter(Number.isFinite).sort((a, b) => a - b);
            const percentile = p => Math.round(values[Math.ceil(values.length * p) - 1] * 10) / 10;
            if (values.length) metrics[field] = { n: values.length, p50: percentile(.5), p95: percentile(.95) };
        }
        return [key, metrics];
    }));
}

class DictationTiming {
    constructor(source, start, now = () => performance.now()) {
        this.now = now;
        this.started = now();
        this.row = { source, start };
    }

    ready() { this.row.readyMs = this.now() - this.started; }
    stop() {
        this.stopped = this.now();
        this.row.length = this.stopped - this.started - (this.row.readyMs ?? 0) < 10000 ? 'short' : 'long';
        if (this.previewed) this.row.firstTextMs = 0;
    }
    text() {
        this.previewed = true;
        if (this.stopped != null) this.row.firstTextMs ??= this.now() - this.stopped;
    }
    finish(pasted) {
        if (this.stopped != null) this.row[pasted ? 'pasteMs' : 'copyMs'] = this.now() - this.stopped;
        return this.row;
    }
}

module.exports = { DictationTiming, summarize };
