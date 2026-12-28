# Dictation delivery and mobile recovery

**Goal:** decide at stop whether the take needs polishing. Get the words back without waiting for another request when they don't. Don't follow a window switch with a paste.

## How to use it

- **Desktop:** start with the normal hotkey. Stop normally for your configured style, or press **Ctrl+Shift+Enter** (**Cmd+Shift+Enter** on Mac) for verbatim text. The extra shortcut is registered only while recording, if available. If focus changed or can't be checked, look for **Copied** and paste manually. A superseded take goes to History instead of replacing the newer take's clipboard.
- **Mobile:** choose **Stop and copy** or **Stop · verbatim**. The result stays on screen. Switch between Polished and Verbatim and copy the version you want without another request. Leaving the recorder stops the mic and offers the saved take for transcription or discard, not automatic upload. An interrupted take can only be recovered if the OS finished writing the audio and hasn't evicted the file.

## What changed

The Electron renderer registers its recording callback before VAD initialization finishes. Start and stop run in sequence, even during a permission prompt. It opens the default device before enumerating fallback devices, reports readiness after VAD starts and closes tracks on stop. Very short speech tails are padded, not dropped. Ordered chunks still commit through `@koe/core`. The worker skips premature managed polishing of rolling chunks. The per-take choice is applied before the final segment leaves the main process and before the coordinator requests refinement.

On Windows a single app-lifetime PowerShell child loads Forms once. The main process exchanges only control messages and numeric foreground process/window/focus handles with it. The helper checks them again immediately before sending Ctrl+V. macOS checks the front process/window; Linux uses the active X window. Missing identity, unavailable automation and failed comparisons fall back to clipboard delivery. The guard is not atomic with OS key delivery; it cannot detect every field or tab change inside the same native window. “Pasted” means the key command completed, not that a target app acknowledged insertion.

Expo records in the foreground only. The audio plugin supplies `RECORD_AUDIO`; background mic and notification permissions are no longer requested for recording. `REQUEST_INSTALL_PACKAGES` remains for the existing Android updater. Completed parts are checkpointed using the existing SecureStore retry record; after each successful part its text and remaining URIs are saved before local audio cleanup. Imported files are copied into the app's sandbox. The original picker file is not deleted. History stores raw and polished text. No new backend, database schema or processing service. Verbatim still requires transcription; it is not offline speech recognition.

## Windows evidence

Measured on Windows in this checkout, with other build work on the machine. Times in **ms, p50 / p95** (nearest rank). `scripts/bench-dictation.js` runs a dry replay, not a speech benchmark. It measures the previous PowerShell launch + Forms load vs a prewarmed helper round trip that reads foreground focus. **No keys are sent, no clipboard is changed and no audio is uploaded.** The measured component alone was **1,123.5 / 2,765.2** before and **0.2 / 1.2** after (80 probes per configuration). The helper's one-time startup is outside the stop path; a take started before it's ready falls back to copy.

| Synthetic take (20 per row per mode) | Ready, all | First text after stop, all | Stop → paste estimate, before | After, polished | After, verbatim |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 s cold | 260 / 260 | 230 / 230 | 1505.9 / 3603.7 | 510.2 / 511.5 | 230.4 / 236.3 |
| 3 s warm | 65 / 65 | 230 / 230 | 1617.4 / 2956.4 | 510.2 / 510.6 | 230.4 / 231.5 |
| 32 s cold | 260 / 260 | 0 / 0 | 1695.6 / 2985.5 | 470.2 / 471.2 | 190.4 / 191.4 |
| 32 s warm | 65 / 65 | 0 / 0 | 1642.3 / 3235.2 | 470.2 / 470.3 | 190.4 / 190.7 |

The replay fixes mic readiness, transcription (230 ms short, 190 ms remaining on long), and polish (280 ms). Long takes assume a preview already exists. Only the shell cost varies. The numbers do not establish a live speedup against another product.

**Separate capture measurement:** the built renderer, actual Silero model and packaged audio worklet ran against Chromium's fake mic. Renderer toggle → ready took **960.8 / 1644.1** immediately after navigation vs **73.6 / 103.7** on the next start (20 each). No real mic, global shortcut, IPC transit or network. The worklet was loaded from the packaged bytes via a blob for the offline harness. Cold start remains noticeable.

**Live measurements:** none collected. With a configured app, `[DictationTiming]` in the local main log reports the last 100 completed takes, first start vs subsequent starts, short (<10 s) vs long. `readyMs` ends at the VAD-ready IPC; `firstTextMs` ends when the first non-empty ordered text is available in the main process (zero if already available). Only previews received while recording are shown; this is not a screen paint measurement. `pasteMs` and `copyMs` are separate. Timings contain no audio, transcript, device or target identifiers. Failed/empty takes and retries aren't latency samples.

## Verification

From the project root, install the locked workspace, build core and run:

```sh
pnpm build:core
node --test scripts/dictation.test.js scripts/shortcuts.test.js
pnpm exec vite build
pnpm exec electron-builder --win --dir --publish never
pnpm verify:desktop-package
pnpm --dir apps/mobile type-check
pnpm --dir apps/mobile lint
pnpm --dir apps/mobile exec expo install --check
pnpm --dir apps/mobile exec expo export --platform android --platform ios --max-workers 2
# Windows only
node scripts/bench-dictation.js --baseline
node scripts/bench-dictation.js
node scripts/bench-dictation.js --verbatim
```

For the optional offline render and capture checks, provide `playwright-core` (tested with 1.58.2) via `NODE_PATH` and set `CHROME_PATH` to a local Chromium executable. Run `node scripts/bench-capture.js` and `node scripts/mobile-replay.js`. Set `EVIDENCE_DIR` for mobile screenshots. The replay drives the real screen, recorder controller, pipeline and retry serialization on React Native Web with simulated OS, secure store, clipboard, history and provider edges. It covers denial, a 620 ms take, both copy actions, app backgrounding, remount, simultaneous processing and storage failure, retry, verbatim stop, cancellation, file cleanup and a 30-second rotation with an ordered final tail. It doesn't test hardware, real secure storage limits, OS audio interruptions or transcription accuracy.

**Build results:** the unpacked Windows x64 app passed `verify:desktop-package`. Mobile TypeScript, lint, the offline Expo version check, Android prebuild and both Hermes exports passed. The generated Android manifest includes `RECORD_AUDIO` and no background microphone or notification permission. These are JS bundles, not installable mobile builds. Native debug APK **not built**. A worktree-local Gradle cache bypassed corrupt shared Maven POMs. Short staging adapted from the keyboard branch got past the initial prefab launch, but the Android SDK's Ninja rejected a 261-character `libfbjni.so` path in the isolated cache. Native verification still needs a short checkout and Gradle cache path, or a Linux/macOS build host. No physical device, iOS native build, macOS/Linux automation, real recording or external provider was used.

## Renders

Desktop components with local test state, not a live paste:

![Desktop shortcut reference](dictation/desktop-shortcuts.png)
![Clipboard fallback](dictation/desktop-copy.png)

Mobile recorder in a 390 × 760 test viewport, not device screenshots:

<img src="dictation/mobile-recording.png" width="250" alt="Recording controls"> <img src="dictation/mobile-result.png" width="250" alt="Polished and verbatim result"> <img src="dictation/mobile-recovery.png" width="250" alt="Interrupted take ready for recovery">

## Branch audit

Base `19541ec` already includes `mobile` (`fbffcff`) and `codex/macos-release-build` (`154cfe9`). The four commits unique to `mobile-keyboard` (`2dc1ed9`) add an Android native scaffold, build staging and an IME that calls `commitPrototypeText` with a literal resource. The branch remains intact; it was not merged into the current Expo app. No release or deployment is part of these checks.
