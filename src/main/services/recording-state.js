const { captureTarget } = require('./clipboard');
const { DictationTiming } = require('./dictation-timing');

let active;
let isRecording = false;
let currentSessionId = 0;

function setRecording(nextState) {
    if (nextState === isRecording) {
        return { isRecording, sessionId: currentSessionId };
    }

    isRecording = nextState;

    if (isRecording) {
        currentSessionId += 1;
        active = {
            timing: new DictationTiming('live', currentSessionId === 1 ? 'cold' : 'warm'),
            // Capture immediately without delaying mic startup. The paste queue awaits this token.
            target: captureTarget(),
            verbatim: false
        };
    } else {
        active.timing.stop();
    }

    return { isRecording, sessionId: currentSessionId };
}

function toggleRecording() {
    return setRecording(!isRecording);
}

function getRecordingState() {
    return { isRecording, sessionId: currentSessionId };
}

module.exports = {
    getCapture: id => id === currentSessionId ? active : null,
    getRecordingState,
    setRecording,
    toggleRecording
};
