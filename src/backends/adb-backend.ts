import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

import {
  forwardWebViewSocket,
  listWebViewSockets,
  removeWebViewForward,
  resolvePackagePids,
  selectWebViewSocket,
} from './adb-forward.js';
import { loadHelperArtifact } from './android-instrumentation/artifact.js';
import {
  assertClipboardWriteSucceeded,
  buildClipboardInstrumentArgs,
  encodeClipboardText,
} from './android-instrumentation/clipboard.js';
import {
  isHelperIncompleteCaptureError,
  isHelperNotInstalledError,
  isUntrustedHelperError,
} from './android-instrumentation/errors.js';
import {
  assertInstalledHelperTrusted,
  ensureHelperInstalled,
  HelperTrustCache,
  installHelper,
  INSTRUMENTATION_NOT_FOUND_SIGNATURE,
} from './android-instrumentation/installer.js';
import {
  HELPER_INSTRUMENTATION,
  reassembleInstrumentationXml,
} from './android-instrumentation/snapshot.js';
import type {
  AppStateResult,
  DeviceBackend,
  DeviceButton,
  DeviceInfo,
  ElementQuery,
  LogsResult,
  ScreenshotFileResult,
  ScreenshotOptions,
  ScreenshotResult,
  ScrollDirection,
  ScrollToElementResult,
  SnapshotResult,
  TapElementOptions,
  TapResult,
  UIElement,
  WebViewCdpInput,
  WebViewCdpOutcome,
  WindowSize,
} from './types.js';
import { runWebViewCdp } from './webview-cdp.js';
import { findAlertButton, NO_ALERT_MESSAGE } from '../utils/alert-labels.js';
import {
  assertAndroidHittable,
  hasInputMethodAbove,
  parseInputMethodTouchableRegion,
  setAndroidNodeInfo,
} from '../utils/android-hit-test.js';
import type { AndroidWindowInfo } from '../utils/android-hit-test.js';
import {
  findElement,
  describeElement,
  computeSwipeEnd,
  visibleCenter,
} from '../utils/element.js';
import { exec, execStrict, isCommandAvailable } from '../utils/exec.js';
import type { ExecSecret } from '../utils/exec.js';
import {
  hardenArtifactFile,
  resolveArtifactPath,
} from '../utils/output-path.js';
import { scrollUntilInViewport } from '../utils/scroll.js';
import { pollForElement } from '../utils/wait-for-element.js';

// `uiautomator dump` exits 0 and prints its success banner even when it fails, so
// the XML payload is the only trustworthy signal.
const DUMP_ATTEMPTS = 3;

const DUMP_RETRY_DELAY_MS = 750;

// Healthy dumps take ~150ms-2s, and even a failing one returns in ~2s.
const DUMP_TIMEOUT_MS = 15_000;

// Caps all attempts plus backoff, so worst case does not scale with retries.
const DUMP_DEADLINE_MS = 25_000;

// Writable by the shell user without scoped-storage restrictions.
const DUMP_REMOTE_DIR = '/data/local/tmp';

// The instrumentation helper skips uiautomator's idle wait, so it must be
// bounded by its own timeout rather than relying on "eventually idle".
const INSTRUMENT_TIMEOUT_MS = 8_000;

// `am instrument` streams the whole hierarchy as base64 status records; a deep
// tree can produce a few hundred KB, so raise the exec buffer above the default
// 10MB guard to keep an overflow from masquerading as a helper crash.
const INSTRUMENT_MAX_BUFFER = 16 * 1024 * 1024;

// Writing the clipboard is a single binder call; bound it like a snapshot.
const CLIPBOARD_TIMEOUT_MS = 15_000;

// In `auto` mode, try a single fast uiautomator dump first (it wins instantly
// on idle screens) before paying for the instrumentation path.
const AUTO_PROBE_DUMP_ATTEMPTS = 1;

// The shipped helper's fixed 500 ms stabilization window can miss transitions.
const HELPER_INCOMPLETE_RETRIES = 2;

const HELPER_INCOMPLETE_RETRY_DELAY_MS = 250;

// Leave enough budget for the helper's minimum timeout.
const HELPER_RETRY_MIN_REMAINING_MS = 1_000;

// A failed capture suggests a busy screen, where each dump can waste ~11 s.
const HELPER_FIRST_FALLBACK_DUMP_ATTEMPTS = 1;

const KEYCODE_ESCAPE = '111';

const KEYCODE_BACK = '4';

// How long the keyboard may take to hide after each key.
const KEYBOARD_HIDE_TIMEOUT_MS = 2_000;

const KEYBOARD_POLL_INTERVAL_MS = 100;

// Reads only the `mInputShown` line: the full dump is ~1 MB. `|| true` keeps a
// missing line from failing the command, so that state reads as unknown.
const KEYBOARD_STATE_COMMAND =
  'dumpsys input_method | grep -m1 mInputShown || true';

/**
 * - `helper-first`: helper, then dump on non-trust failures (default with APK).
 * - `auto`: quick dump, then helper; skip later quick dumps once the helper wins.
 * - `instrument`: helper only, with no fallback.
 * - `dump`: stock uiautomator only (default without APK).
 * Trust failures never fall back in any mode.
 */
export type AdbSnapshotMode = 'helper-first' | 'auto' | 'instrument' | 'dump';

const SNAPSHOT_MODES: readonly AdbSnapshotMode[] = [
  'helper-first',
  'auto',
  'instrument',
  'dump',
];

type Capture = { xml: string; source: 'dump' | 'instrument' };

export type AdbBackendOptions = {
  /**
   * Overrides `DEVICE_MCP_ADB_SNAPSHOT`; otherwise use the artifact-aware default.
   */
  snapshotMode?: AdbSnapshotMode;
};

function isSnapshotMode(value: unknown): value is AdbSnapshotMode {
  return SNAPSHOT_MODES.includes(value as AdbSnapshotMode);
}

function readSnapshotModeFromEnv(): AdbSnapshotMode | undefined {
  const raw = process.env.DEVICE_MCP_ADB_SNAPSHOT?.trim().toLowerCase();
  return isSnapshotMode(raw) ? raw : undefined;
}

/**
 * Check that a dump produced complete hierarchy XML.
 *
 * `<hierarchy` alone sits at the start of the file, so requiring the closing tag
 * too is what rejects a truncated write before it reaches the tolerant regex
 * parser. An empty screen still emits a complete root, keeping "no elements"
 * distinguishable from a failed capture.
 *
 * @param xml - Raw stdout captured from the dumped file.
 * @returns True when the payload is complete hierarchy XML.
 */
function isValidHierarchyXml(xml: string): boolean {
  return xml.includes('<hierarchy') && xml.includes('</hierarchy>');
}

/**
 * Build a single-line diagnostic from a dump's output streams.
 *
 * @param stderr - Standard error captured from the dump.
 * @param stdout - Standard output captured from the dump.
 * @returns A description of why the dump was rejected.
 */
function summarizeDumpOutput(stderr: string, stdout: string): string {
  const detail = [stderr, stdout]
    .map((stream) => stream.trim())
    .filter(Boolean)
    .join(' | ');
  return detail
    ? `uiautomator produced no usable hierarchy (${detail})`
    : 'uiautomator produced no usable hierarchy';
}

/**
 * Pick remediation advice that matches how the dump actually failed, so an
 * unreachable device is not misreported as an animation problem.
 *
 * @param failures - The collected per-attempt failure details.
 * @returns Actionable guidance for the caller.
 */
function describeDumpRemediation(failures: string): string {
  const detail = failures.toLowerCase();

  if (detail.includes('not found') || detail.includes('device offline')) {
    return (
      'The device was unreachable during the dump. Confirm it is still connected ' +
      'with `adb devices` and that the serial is correct.'
    );
  }

  return (
    'The most common cause is that uiautomator never observed an idle window ' +
    '("ERROR: could not get idle state."), which means something on screen is ' +
    'animating or redrawing continuously.\n' +
    'Things to check:\n' +
    '  - Disable animations: adb shell settings put global window_animation_scale 0 ' +
    '(also transition_animation_scale and animator_duration_scale).\n' +
    '  - Animation scales do NOT stop JS-driven React Native animations ' +
    '(Animated.loop with useNativeDriver: false), indeterminate ProgressBars, ' +
    'shimmer/skeleton loaders, or video/SurfaceView playback. Look for one of those ' +
    'on the current screen and use device_screenshot to confirm what is on it.'
  );
}

/**
 * Single-quotes text for the device shell: `adb shell` joins its argv unescaped.
 *
 * @param text - The text to quote.
 * @returns The quoted text.
 */
function quoteForDeviceShell(text: string): string {
  return `'${text.replace(/'/gu, `'\\''`)}'`;
}

export class AdbBackend implements DeviceBackend {
  readonly kind = 'adb' as const;

  readonly platform = 'android' as const;

  readonly #serial: string;

  #recordingProcess: ChildProcess | null = null;

  #recordingPath: string | null = null;

  readonly #recordingRemotePath = '/sdcard/device-mcp-recording.mp4';

  #windowSize: Promise<WindowSize> | undefined;

  // Installation is cached; trust is still checked before every helper run.
  #helperInstalled = false;

  readonly #helperTrust = new HelperTrustCache();

  // Serializes snapshot captures so overlapping `am instrument` runs (e.g. a
  // tap that triggers a nested snapshot) do not race on the single helper.
  #captureQueue: Promise<unknown> = Promise.resolve();

  readonly #snapshotModeOption: AdbSnapshotMode | undefined;

  #defaultSnapshotMode: Promise<AdbSnapshotMode> | null = null;

  // Reset when a dump fallback succeeds, giving the quick dump another chance.
  #autoSkipQuickDump = false;

  constructor(serial: string, options: AdbBackendOptions = {}) {
    if (
      options.snapshotMode !== undefined &&
      !isSnapshotMode(options.snapshotMode)
    ) {
      throw new Error(
        `Unknown ADB snapshot mode "${String(options.snapshotMode)}". ` +
          `Expected one of: ${SNAPSHOT_MODES.join(', ')}.`,
      );
    }
    this.#serial = serial;
    this.#snapshotModeOption = options.snapshotMode;
  }

  async #adb(args: string[], secret?: ExecSecret): Promise<string> {
    return execStrict('adb', ['-s', this.#serial, ...args], { secret });
  }

  async ensureConnected(): Promise<void> {
    if (!(await isCommandAvailable('adb'))) {
      throw new Error(
        'adb is not installed or not on $PATH.\n' +
          'Install Android SDK platform-tools.',
      );
    }
    const state = await this.#adb(['get-state']);
    if (state.trim() !== 'device') {
      throw new Error(
        `Device ${this.#serial} is not ready (state: ${state.trim()})`,
      );
    }
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    const [model, version] = await Promise.all([
      this.#adb(['shell', 'getprop', 'ro.product.model']),
      this.#adb(['shell', 'getprop', 'ro.build.version.release']),
    ]);
    return {
      platform: 'android',
      deviceId: this.#serial,
      name: model.trim(),
      osVersion: version.trim(),
      state: 'device',
    };
  }

  async snapshot(): Promise<SnapshotResult> {
    const { capture, captureMs } = await this.#serializeCapture(async () => {
      // Time the capture itself, not the wait for an earlier capture.
      const start = Date.now();
      const result = await this.#dumpUiHierarchy();
      return { capture: result, captureMs: Date.now() - start };
    });
    const hierarchy = parseAndroidHierarchy(capture.xml);
    return {
      platform: 'android',
      hierarchy,
      raw: capture.xml,
      timestamp: Date.now(),
      source: capture.source,
      captureMs,
    };
  }

  async tapElement(
    query: ElementQuery,
    options?: TapElementOptions,
  ): Promise<TapResult> {
    const element =
      options?.element ?? findElement((await this.snapshot()).hierarchy, query);
    if (!element) {
      throw new Error(
        `Element not found: ${JSON.stringify(query)}\n` +
          'Use device_snapshot to inspect the current UI hierarchy.',
      );
    }

    const screen = await this.#cachedWindowSize();
    const { x, y } = visibleCenter(element, screen);
    await this.#assertHittable(element, { x, y }, screen);
    await this.tapCoordinates(x, y);

    return {
      success: true,
      x,
      y,
      targetDescription: describeElement(element),
    };
  }

  async getElementText(query: ElementQuery): Promise<string> {
    const snapshot = await this.snapshot();
    const element = findElement(snapshot.hierarchy, query);
    if (!element) {
      throw new Error(
        `Element not found: ${JSON.stringify(query)}\n` +
          'Use device_snapshot to inspect the current UI hierarchy.',
      );
    }
    return element.label ?? element.value ?? '';
  }

  async tapCoordinates(x: number, y: number): Promise<void> {
    await this.#adb(['shell', 'input', 'tap', String(x), String(y)]);
  }

  async typeText(text: string): Promise<void> {
    // Select the text (Shift + MOVE_END from the start, then Ctrl+A), then
    // delete it with DEL (67).
    await this.#adb(['shell', 'input', 'keyevent', 'KEYCODE_MOVE_HOME']);
    await this.#adb([
      'shell',
      'input',
      'keyevent',
      '--longpress',
      'KEYCODE_SHIFT_LEFT',
      'KEYCODE_MOVE_END',
    ]);
    // In a React Native field (API 36) the Shift selection selects nothing,
    // so DEL removed one character. `keycombination` (newer Android only) is
    // best effort: without it the clear is no worse than before.
    await exec('adb', [
      '-s',
      this.#serial,
      'shell',
      'input',
      'keycombination',
      'KEYCODE_CTRL_LEFT',
      'KEYCODE_A',
    ]);
    await this.#adb(['shell', 'input', 'keyevent', '67']);
    // `input text` with no argument throws on the device, and the field is
    // already empty.
    if (text.length === 0) {
      return;
    }
    // `input text` reads `%s` as a space, so a literal `%s` is typed in two
    // calls; everything else is quoted for the device shell.
    const pieces = text.split('%s');
    for (const [index, piece] of pieces.entries()) {
      const quoted = quoteForDeviceShell(
        `${index > 0 ? 's' : ''}${piece}${index < pieces.length - 1 ? '%' : ''}`,
      );
      await this.#adb(
        ['shell', 'input', 'text', quoted],
        [text, piece, quoted],
      );
    }
  }

  async swipe(
    direction: 'up' | 'down' | 'left' | 'right',
    startX?: number,
    startY?: number,
    distance?: number,
  ): Promise<void> {
    const d = distance ?? 500;
    const sx = startX ?? 540;
    const sy = startY ?? 960;
    const [endX, endY] = computeSwipeEnd(sx, sy, direction, d);
    const durationMs = 300;

    await this.#adb([
      'shell',
      'input',
      'swipe',
      String(sx),
      String(sy),
      String(endX),
      String(endY),
      String(durationMs),
    ]);
  }

  async waitForElement(
    query: ElementQuery,
    timeoutMs = 10_000,
    intervalMs = 500,
  ): Promise<UIElement> {
    return pollForElement(
      async () => this.snapshot(),
      query,
      timeoutMs,
      intervalMs,
    );
  }

  async getAppState(bundleId: string): Promise<AppStateResult> {
    const raw = await this.#adb(['shell', 'dumpsys', 'activity', 'processes']);

    const pidMatch = raw.match(
      new RegExp(`PID #(\\d+):.*${bundleId.replace(/\./gu, '\\.')}`, 'u'),
    );

    if (pidMatch) {
      return {
        bundleId,
        state: 'Running',
        pid: parseInt(pidMatch[1], 10),
      };
    }

    const pmResult = await this.#adb([
      'shell',
      'pm',
      'list',
      'packages',
      quoteForDeviceShell(bundleId),
    ]);
    if (pmResult.includes(bundleId)) {
      return { bundleId, state: 'Installed (not running)' };
    }

    return { bundleId, state: 'Not Installed' };
  }

  /**
   * Run a capture after any in-flight capture completes, so concurrent
   * snapshots never overlap an `am instrument` run on the shared helper.
   *
   * @param capture - The capture operation to serialize.
   * @returns The capture result.
   */
  async #serializeCapture<Result>(
    capture: () => Promise<Result>,
  ): Promise<Result> {
    const run = this.#captureQueue.then(capture, capture);
    this.#captureQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #resolveSnapshotMode(): Promise<AdbSnapshotMode> {
    const explicit = this.#snapshotModeOption ?? readSnapshotModeFromEnv();
    if (explicit) {
      return explicit;
    }
    // Resolve once per backend. Keep warnings off the MCP stdio transport.
    this.#defaultSnapshotMode ??= loadHelperArtifact().then(
      (): AdbSnapshotMode => 'helper-first',
      (error: unknown): AdbSnapshotMode => {
        const reason = error instanceof Error ? error.message : String(error);
        console.error(
          `adb snapshot: the bundled snapshot helper is unavailable (${reason}). ` +
            "Using snapshot mode 'dump'. Set snapshotMode or " +
            'DEVICE_MCP_ADB_SNAPSHOT to choose a mode explicitly.',
        );
        return 'dump';
      },
    );
    return this.#defaultSnapshotMode;
  }

  async #dumpUiHierarchy(): Promise<Capture> {
    const mode = await this.#resolveSnapshotMode();
    const failures: string[] = [];
    const deadline = Date.now() + DUMP_DEADLINE_MS;

    if (mode === 'dump') {
      const xml = await this.#tryDumpViaUiautomator(
        deadline,
        DUMP_ATTEMPTS,
        failures,
      );
      if (xml !== null) {
        return { xml, source: 'dump' };
      }
      throw new Error(this.#composeDumpFailure(failures));
    }

    let quickDumpFailed = false;
    if (mode === 'auto' && !this.#autoSkipQuickDump) {
      const quick = await this.#tryDumpViaUiautomator(
        deadline,
        AUTO_PROBE_DUMP_ATTEMPTS,
        failures,
      );
      if (quick !== null) {
        return { xml: quick, source: 'dump' };
      }
      quickDumpFailed = true;
    }

    const helper = await this.#dumpViaInstrumentation(deadline, failures);
    if (helper.xml !== null) {
      if (quickDumpFailed) {
        this.#autoSkipQuickDump = true;
      }
      return { xml: helper.xml, source: 'instrument' };
    }

    if (mode === 'instrument') {
      throw new Error(this.#composeDumpFailure(failures));
    }

    const fallbackAttempts =
      mode === 'helper-first' && helper.ran
        ? HELPER_FIRST_FALLBACK_DUMP_ATTEMPTS
        : DUMP_ATTEMPTS;
    const fallback = await this.#tryDumpViaUiautomator(
      deadline,
      fallbackAttempts,
      failures,
    );
    if (fallback !== null) {
      this.#autoSkipQuickDump = false;
      return { xml: fallback, source: 'dump' };
    }

    throw new Error(this.#composeDumpFailure(failures));
  }

  /**
   * Recover from transient captures and missing installs; propagate trust errors.
   *
   * @param deadline - Absolute time (ms) the overall snapshot must finish by.
   * @param failures - Accumulator for diagnostic messages across dump paths.
   * @returns XML or null, and whether instrumentation started before failure.
   */
  async #dumpViaInstrumentation(
    deadline: number,
    failures: string[],
  ): Promise<{ xml: string | null; ran: boolean }> {
    const run = { ran: false };
    let reinstalled = false;
    let incompleteRetries = 0;

    for (;;) {
      try {
        const xml = await this.#runInstrumentation(deadline, run);
        if (isValidHierarchyXml(xml)) {
          return { xml, ran: run.ran };
        }
        failures.push(
          reinstalled
            ? 'instrument: output was not complete hierarchy XML after reinstall'
            : 'instrument: output was not complete hierarchy XML',
        );
        break;
      } catch (error) {
        // Never hide an untrusted helper behind a retry or dump fallback.
        if (isUntrustedHelperError(error)) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);

        if (
          isHelperIncompleteCaptureError(error) &&
          incompleteRetries < HELPER_INCOMPLETE_RETRIES &&
          deadline - Date.now() >
            HELPER_INCOMPLETE_RETRY_DELAY_MS + HELPER_RETRY_MIN_REMAINING_MS
        ) {
          incompleteRetries += 1;
          failures.push(
            `instrument: ${message} (retry ${incompleteRetries}/${HELPER_INCOMPLETE_RETRIES})`,
          );
          await new Promise((resolve) => {
            setTimeout(resolve, HELPER_INCOMPLETE_RETRY_DELAY_MS);
          });
          continue;
        }

        const helperMissing =
          !reinstalled &&
          (isHelperNotInstalledError(error) ||
            (this.#helperInstalled &&
              message.includes(INSTRUMENTATION_NOT_FOUND_SIGNATURE)));
        if (helperMissing) {
          reinstalled = true;
          this.#helperInstalled = false;
          this.#helperTrust.forget();
          continue;
        }

        failures.push(`instrument: ${message}`);
        break;
      }
    }
    return { xml: null, ran: run.ran };
  }

  /**
   * Ensure the helper is installed, then run it and reassemble its output.
   *
   * @param deadline - Absolute time (ms) the overall snapshot must finish by.
   * @param run - Set to `ran: true` once `am instrument` is started.
   * @param run.ran - Whether `am instrument` has run.
   * @returns The reassembled hierarchy XML.
   */
  async #runInstrumentation(
    deadline: number,
    run: { ran: boolean },
  ): Promise<string> {
    if (!this.#helperInstalled) {
      await ensureHelperInstalled(this.#serial);
      this.#helperInstalled = true;
    }

    // Per-use check: the helper can be replaced between snapshots or retries.
    await assertInstalledHelperTrusted(this.#serial, this.#helperTrust);

    const remainingMs = deadline - Date.now();
    const timeoutMs = Math.max(
      1_000,
      Math.min(INSTRUMENT_TIMEOUT_MS, remainingMs),
    );

    run.ran = true;
    const { stdout } = await exec(
      'adb',
      [
        '-s',
        this.#serial,
        'shell',
        'am',
        'instrument',
        '-w',
        '-e',
        'waitForIdleTimeoutMs',
        '0',
        '-e',
        'timeoutMs',
        String(timeoutMs),
        HELPER_INSTRUMENTATION,
      ],
      // Bound the exec above the helper's own timeout, and raise the buffer so
      // a large tree is not misreported as a crash.
      { timeoutMs: timeoutMs + 5_000, maxBuffer: INSTRUMENT_MAX_BUFFER },
    );

    return reassembleInstrumentationXml(stdout);
  }

  /**
   * Run the uiautomator dump retry loop, swallowing failure into null.
   *
   * @param deadline - Absolute time (ms) the overall snapshot must finish by.
   * @param maxAttempts - How many dump attempts to make.
   * @param failures - Accumulator for diagnostic messages across dump paths.
   * @returns The hierarchy XML, or null when every attempt failed.
   */
  async #tryDumpViaUiautomator(
    deadline: number,
    maxAttempts: number,
    failures: string[],
  ): Promise<string | null> {
    try {
      return await this.#dumpViaUiautomator(deadline, maxAttempts, failures);
    } catch {
      // Failures are already recorded in the accumulator.
      return null;
    }
  }

  /**
   * The stock `uiautomator dump` capture with bounded retries.
   *
   * `uiautomator dump` exits 0 and prints its success banner even when it fails,
   * so the XML payload is the only trustworthy signal.
   *
   * @param deadline - Absolute time (ms) the overall snapshot must finish by.
   * @param maxAttempts - How many dump attempts to make.
   * @param failures - Accumulator for diagnostic messages across dump paths.
   * @returns The hierarchy XML.
   * @throws If every attempt failed to produce complete hierarchy XML.
   */
  async #dumpViaUiautomator(
    deadline: number,
    maxAttempts: number,
    failures: string[],
  ): Promise<string> {
    const startFailures = failures.length;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        failures.push(
          `dump attempt ${attempt}: skipped, ${DUMP_DEADLINE_MS}ms budget exhausted`,
        );
        break;
      }

      // Unique per attempt: on a shared path a failed dump leaves the previous
      // file behind, so `cat` silently returns an earlier screen's hierarchy.
      const remotePath = `${DUMP_REMOTE_DIR}/device-mcp-dump-${randomUUID()}.xml`;

      try {
        const dump = await exec(
          'adb',
          ['-s', this.#serial, 'shell', 'uiautomator', 'dump', remotePath],
          // Never outlive the overall deadline.
          { timeoutMs: Math.min(DUMP_TIMEOUT_MS, remainingMs) },
        );
        const xml = await this.#adb(['shell', 'cat', remotePath]);

        if (isValidHierarchyXml(xml)) {
          return xml;
        }

        failures.push(
          `dump attempt ${attempt}: ${summarizeDumpOutput(dump.stderr, dump.stdout)}`,
        );
      } catch (error) {
        failures.push(
          `dump attempt ${attempt}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        // Never let cleanup mask the dump outcome.
        await this.#adb(['shell', 'rm', '-f', remotePath]).catch(
          () => undefined,
        );
      }

      const backoffMs = DUMP_RETRY_DELAY_MS * attempt;
      if (attempt < maxAttempts && Date.now() + backoffMs < deadline) {
        await new Promise((resolve) => {
          setTimeout(resolve, backoffMs);
        });
      }
    }

    const attemptCount = failures.length - startFailures;
    throw new Error(
      `uiautomator failed to capture the UI hierarchy after ${attemptCount} attempts.`,
    );
  }

  /**
   * Build the final error when every snapshot path has failed.
   *
   * @param failures - The collected per-path failure details.
   * @returns A single actionable error message.
   */
  #composeDumpFailure(failures: string[]): string {
    const detail = failures.join('\n');
    const remediation = describeDumpRemediation(detail);
    return `Failed to capture the UI hierarchy.\n${detail}\n${remediation}`;
  }

  screenshot(
    outputPath?: string,
    options?: { encode?: true },
  ): Promise<ScreenshotResult>;

  screenshot(
    outputPath: string | undefined,
    options: { encode: false },
  ): Promise<ScreenshotFileResult>;

  screenshot(
    outputPath?: string,
    options?: ScreenshotOptions,
  ): Promise<ScreenshotResult | ScreenshotFileResult>;

  async screenshot(
    outputPath?: string,
    options?: ScreenshotOptions,
  ): Promise<ScreenshotResult | ScreenshotFileResult> {
    const localPath = resolveArtifactPath(outputPath, 'screenshot');
    // Unique per capture so a failed screencap can never be pulled as a stale
    // image from an earlier call.
    const remotePath = `${DUMP_REMOTE_DIR}/device-mcp-screenshot-${randomUUID()}.png`;
    try {
      await this.#adb(['shell', 'screencap', '-p', remotePath]);
      await execStrict('adb', [
        '-s',
        this.#serial,
        'pull',
        remotePath,
        localPath,
      ]);
    } finally {
      await this.#adb(['shell', 'rm', '-f', remotePath]).catch(() => undefined);
    }
    hardenArtifactFile(localPath);
    if (options?.encode === false) {
      return { data: undefined, format: 'png', path: localPath };
    }
    const data = await readFile(localPath, 'base64');
    return { data, format: 'png', path: localPath };
  }

  async openApp(bundleId: string): Promise<void> {
    await this.#adb([
      'shell',
      'monkey',
      '-p',
      quoteForDeviceShell(bundleId),
      '-c',
      'android.intent.category.LAUNCHER',
      '1',
    ]);
  }

  async closeApp(bundleId: string): Promise<void> {
    await this.#adb([
      'shell',
      'am',
      'force-stop',
      quoteForDeviceShell(bundleId),
    ]);
  }

  async pressButton(button: DeviceButton): Promise<void> {
    // Android keyevent codes
    const keyMap: Record<DeviceButton, string> = {
      home: '3',
      back: '4',
      enter: '66',
      lock: '26',
    };
    await this.#adb(['shell', 'input', 'keyevent', keyMap[button]]);
  }

  /**
   * Hides the software keyboard, and does nothing when no keyboard is shown.
   * Sends ESCAPE and polls for up to {@link KEYBOARD_HIDE_TIMEOUT_MS} until the
   * keyboard hides. If it is still shown, reads the state once more and sends
   * BACK only when that read still sees the keyboard (while the keyboard is
   * shown, BACK only hides it), then checks again.
   *
   * Remaining risk: if the keyboard hides between that last read and BACK
   * (one adb round trip, tens of ms), BACK reaches the app and can navigate
   * back. This needs ESCAPE to take more than the poll window to hide the
   * keyboard and then finish within that gap.
   *
   * When the state can't be read (`mInputShown` is missing), this behaves
   * like 0.8.0: it sends ESCAPE only and does not check the result, because
   * BACK sent blind could navigate.
   *
   * @throws When the keyboard is still shown after ESCAPE and BACK.
   */
  async dismissKeyboard(): Promise<void> {
    const shown = await this.#isKeyboardShown();
    if (shown === false) {
      return;
    }
    await this.#adb(['shell', 'input', 'keyevent', KEYCODE_ESCAPE]);
    if (shown === undefined) {
      return;
    }
    if (await this.#waitForKeyboardHidden()) {
      return;
    }
    // Keep the gap between the last read and BACK as small as possible.
    if ((await this.#isKeyboardShown()) !== true) {
      return;
    }
    await this.#adb(['shell', 'input', 'keyevent', KEYCODE_BACK]);
    if (await this.#waitForKeyboardHidden()) {
      return;
    }
    throw new Error(
      'Keyboard still shown after ESCAPE and BACK. ' +
        'Use device_snapshot to inspect the current UI hierarchy.',
    );
  }

  /**
   * Whether the input method (software keyboard) is shown, from the
   * `mInputShown` line of `dumpsys input_method`.
   *
   * @returns The state, or `undefined` when there is no `mInputShown` line.
   */
  async #isKeyboardShown(): Promise<boolean | undefined> {
    const line = await this.#adb(['shell', KEYBOARD_STATE_COMMAND]);
    const match = line.match(/\bmInputShown=(true|false)\b/u);
    return match ? match[1] === 'true' : undefined;
  }

  /**
   * Polls until the keyboard is hidden. A state that can't be read counts as
   * hidden, so BACK is never sent blind.
   *
   * @returns True once it is hidden; false when it is still shown after
   * {@link KEYBOARD_HIDE_TIMEOUT_MS}.
   */
  async #waitForKeyboardHidden(): Promise<boolean> {
    const deadline = Date.now() + KEYBOARD_HIDE_TIMEOUT_MS;
    for (;;) {
      if ((await this.#isKeyboardShown()) !== true) {
        return true;
      }
      if (Date.now() + KEYBOARD_POLL_INTERVAL_MS > deadline) {
        return false;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, KEYBOARD_POLL_INTERVAL_MS);
      });
    }
  }

  async dismissAlert(accept: boolean): Promise<void> {
    const alert = findAndroidAlert((await this.snapshot()).hierarchy);
    if (!alert) {
      throw new Error(NO_ALERT_MESSAGE);
    }
    const button = findAlertButton(alert, accept);
    await this.tapElement(
      { text: button.value ?? button.label },
      { element: button },
    );
  }

  async getLogs(durationSeconds = 30, filter?: string): Promise<LogsResult> {
    const args = ['shell', 'logcat', '-d', '-t', String(durationSeconds)];
    if (filter) {
      args.push('-e', quoteForDeviceShell(filter));
    }
    const raw = await this.#adb(args);
    const entries = raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^(\d{2}-\d{2}\s+\S+)\s+(\w)\/.*?:\s*(.*)/u);
        if (match) {
          return {
            timestamp: match[1],
            level: match[2],
            message: match[3],
          };
        }
        return { timestamp: '', level: 'info', message: line };
      });
    return { entries, source: 'logcat' };
  }

  async longPress(query: ElementQuery, durationMs = 1000): Promise<TapResult> {
    const snap = await this.snapshot();
    const element = findElement(snap.hierarchy, query);
    if (!element) {
      throw new Error(
        `Element not found: ${JSON.stringify(query)}\n` +
          'Use device_snapshot to inspect the current UI hierarchy.',
      );
    }

    const screen = await this.#cachedWindowSize();
    const { x: cx, y: cy } = visibleCenter(element, screen);
    await this.#assertHittable(element, { x: cx, y: cy }, screen);
    await this.#adb([
      'shell',
      'input',
      'swipe',
      String(cx),
      String(cy),
      String(cx),
      String(cy),
      String(durationMs),
    ]);

    return {
      success: true,
      x: cx,
      y: cy,
      targetDescription: describeElement(element),
    };
  }

  async scrollToElement(
    query: ElementQuery,
    direction: ScrollDirection = 'auto',
    maxAttempts = 10,
  ): Promise<ScrollToElementResult> {
    const windowSize = await this.getWindowSize();
    return scrollUntilInViewport(
      {
        snapshot: async () => this.snapshot(),
        windowSize,
        // The iOS backend's default: from the middle, over 40% of the height.
        swipe: async (finger) =>
          this.swipe(
            finger,
            Math.round(windowSize.width / 2),
            Math.round(windowSize.height / 2),
            Math.round(windowSize.height * 0.4),
          ),
      },
      query,
      direction,
      maxAttempts,
    );
  }

  async getAlertText(): Promise<string> {
    const snap = await this.snapshot();
    const texts = collectAndroidAlertTexts(snap.hierarchy);
    if (texts.length === 0) {
      throw new Error(
        'No alert is currently displayed.\n' +
          'Use device_snapshot to inspect the current UI hierarchy.',
      );
    }
    return texts.join('\n');
  }

  /**
   * Refuse a tap on a covered target (see `assertAndroidHittable`). When the
   * snapshot has a keyboard window above the target, also read where the
   * keyboard takes touches now (`dumpsys window InputMethod`, ~20–30 ms), so
   * a tap under a key the snapshot missed is refused too. Without a keyboard
   * window there is no extra device call. If the read fails, the check uses
   * the snapshot only, as before.
   *
   * @param element - The element to tap.
   * @param point - The tap point.
   * @param point.x - X in pixels.
   * @param point.y - Y in pixels.
   * @param screen - The screen size.
   */
  async #assertHittable(
    element: UIElement,
    point: { x: number; y: number },
    screen: WindowSize,
  ): Promise<void> {
    const dump = hasInputMethodAbove(element)
      ? await this.#adb(['shell', 'dumpsys', 'window', 'InputMethod']).catch(
          () => undefined,
        )
      : undefined;
    assertAndroidHittable(element, point, screen, {
      keyboardRegion:
        dump === undefined ? undefined : parseInputMethodTouchableRegion(dump),
    });
  }

  /**
   * The screen size, read once per backend (one `adb shell wm size`) for the
   * tap viewport check. A failed read is not cached.
   *
   * @returns The screen size in pixels.
   */
  async #cachedWindowSize(): Promise<WindowSize> {
    this.#windowSize ??= this.getWindowSize().catch((error: unknown) => {
      this.#windowSize = undefined;
      throw error;
    });
    return this.#windowSize;
  }

  async getWindowSize(): Promise<WindowSize> {
    const raw = await this.#adb(['shell', 'wm', 'size']);
    const match = raw.match(/(\d+)x(\d+)/u);
    if (match) {
      return {
        width: parseInt(match[1], 10),
        height: parseInt(match[2], 10),
      };
    }
    throw new Error(`Unable to parse window size from: ${raw.trim()}`);
  }

  async getContexts(): Promise<string[]> {
    const sockets = await listWebViewSockets(async (args) =>
      this.#adb(args),
    ).catch(() => []);
    if (sockets.length === 0) {
      return ['NATIVE_APP'];
    }
    return ['NATIVE_APP', 'WEBVIEW'];
  }

  async setContext(context: string): Promise<void> {
    if (context === 'NATIVE_APP' || context.startsWith('WEBVIEW')) {
      return;
    }
    throw new Error(
      `Unknown context "${context}". ADB supports NATIVE_APP and WEBVIEW.`,
    );
  }

  /**
   * Runs a Chrome DevTools Protocol command against a debuggable in-app
   * WebView. Enumerates the WebView devtools socket, forwards it to an
   * ephemeral local TCP port, runs the command, and always removes the forward
   * afterwards. Independent of the Hermes/Metro CDP path.
   *
   * @param input - The CDP method, params, timeout, and optional page url
   * filter.
   * @returns The discriminated WebView CDP outcome.
   */
  async webviewCdp(input: WebViewCdpInput): Promise<WebViewCdpOutcome> {
    const adb = async (args: string[]): Promise<string> => this.#adb(args);
    const sockets = await listWebViewSockets(adb);
    const appPids = await resolvePackagePids(adb, this.#webviewPackage());
    const selection = selectWebViewSocket(sockets, appPids);
    if (!selection.ok) {
      return {
        ok: false,
        code:
          selection.reason === 'none'
            ? 'WEBVIEW_SOCKET_NOT_FOUND'
            : 'WEBVIEW_SOCKET_AMBIGUOUS',
        message: selection.message,
      };
    }
    if (selection.warning) {
      console.error(`webview_cdp: ${selection.warning}`);
    }

    const localPort = await this.#allocateLocalPort();
    try {
      await forwardWebViewSocket(adb, localPort, selection.name);
      return await runWebViewCdp({
        method: input.method,
        params: input.params,
        timeoutMs: input.timeoutMs,
        localPort,
        urlFilter: input.urlFilter,
      });
    } finally {
      await removeWebViewForward(adb, localPort);
    }
  }

  /**
   * Resolves the app package used to disambiguate WebView renderer sockets.
   *
   * @returns The configured WebView package name.
   */
  #webviewPackage(): string {
    return process.env.DEVICE_MCP_WEBVIEW_PACKAGE?.trim() || 'io.metamask';
  }

  /**
   * Reserves a free ephemeral local TCP port for an `adb forward`.
   *
   * @returns A currently-free local port number.
   */
  async #allocateLocalPort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer();
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        server.close(() => resolve(port));
      });
    });
  }

  async getClipboard(): Promise<string> {
    // Reading back is intentionally unsupported: callers write secrets (e.g. a
    // recovery phrase) and must not be able to echo them.
    throw new Error(
      'Reading the clipboard via ADB is not supported. ' +
        'Use the Appium backend to read clipboard contents.',
    );
  }

  /**
   * Write text to the device clipboard through the helper's clipboard
   * instrumentation, so an app's own Paste control can read it. The text is
   * never logged or included in errors.
   *
   * @param text - The text to place on the clipboard.
   */
  async setClipboard(text: string): Promise<void> {
    await this.#serializeCapture(async () => {
      let reinstalled = false;
      for (;;) {
        const artifact = await loadHelperArtifact();
        const runner = artifact.clipboardInstrumentationRunner;
        if (!runner) {
          throw new Error(
            'The bundled Android helper predates clipboard support. ' +
              'Rebuild device-mcp with build:android-helper.',
          );
        }

        // Freshness: upgrades a helper installed before clipboard support.
        if (!this.#helperInstalled) {
          await ensureHelperInstalled(this.#serial);
          this.#helperInstalled = true;
        }
        // Trust: per use, as for snapshots. Never write through a squatter.
        try {
          await assertInstalledHelperTrusted(this.#serial, this.#helperTrust);
        } catch (error) {
          // Removed since it was installed (e.g. emulator wipe): reinstall once.
          if (!reinstalled && isHelperNotInstalledError(error)) {
            reinstalled = true;
            this.#helperInstalled = false;
            this.#helperTrust.forget();
            continue;
          }
          throw error;
        }

        const { stdout, stderr } = await exec(
          'adb',
          ['-s', this.#serial, ...buildClipboardInstrumentArgs(runner, text)],
          {
            timeoutMs: CLIPBOARD_TIMEOUT_MS,
            secret: [text, encodeClipboardText(text)],
          },
        );

        // `am` reports a missing runner as an exception on stderr.
        if (
          !reinstalled &&
          `${stdout}\n${stderr}`.includes(INSTRUMENTATION_NOT_FOUND_SIGNATURE)
        ) {
          // A same-versionCode helper without the clipboard runner: reinstall.
          reinstalled = true;
          this.#helperInstalled = false;
          this.#helperTrust.forget();
          await installHelper(this.#serial, artifact);
          continue;
        }

        assertClipboardWriteSucceeded(stdout, text.length);
        return;
      }
    });
  }

  async startScreenRecording(outputPath?: string): Promise<void> {
    if (this.#recordingProcess) {
      throw new Error('Screen recording is already in progress');
    }
    this.#recordingPath = resolveArtifactPath(outputPath, 'recording');
    this.#recordingProcess = spawn('adb', [
      '-s',
      this.#serial,
      'shell',
      'screenrecord',
      this.#recordingRemotePath,
    ]);
    this.#recordingProcess.on('error', () => {
      this.#recordingProcess = null;
      this.#recordingPath = null;
    });
  }

  async stopScreenRecording(): Promise<string> {
    if (!this.#recordingProcess || !this.#recordingPath) {
      throw new Error('No screen recording in progress');
    }
    const localPath = this.#recordingPath;
    this.#recordingProcess.kill('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    this.#recordingProcess = null;
    this.#recordingPath = null;

    await execStrict('adb', [
      '-s',
      this.#serial,
      'pull',
      this.#recordingRemotePath,
      localPath,
    ]);
    await this.#adb(['shell', 'rm', '-f', this.#recordingRemotePath]);
    hardenArtifactFile(localPath);
    return localPath;
  }
}

const ALERT_MARKER_ID =
  /^(?:[\w.]+:id\/alertTitle|android:id\/button[123]|com\.(?:google\.)?android\.permissioncontroller:id\/.+)$/u;

/**
 * The window root that holds an `AlertDialog` (its title or button ids, also
 * AppCompat's `<app>:id/alertTitle`) or a runtime permission dialog.
 *
 * @param roots - The snapshot's window roots.
 * @returns The alert's window root, or undefined when no alert is shown.
 */
function findAndroidAlert(roots: UIElement[]): UIElement | undefined {
  const hasMarker = (element: UIElement): boolean =>
    ALERT_MARKER_ID.test(element.identifier ?? '') ||
    (element.children ?? []).some(hasMarker);
  return roots.find(hasMarker);
}

function collectAndroidAlertTexts(elements: UIElement[]): string[] {
  const texts: string[] = [];
  for (const el of elements) {
    const isDialog =
      el.type.includes('Dialog') || el.type.includes('AlertDialog');
    if (isDialog) {
      collectTextValues(el.children ?? [], texts);
      return texts;
    }
    if (el.children) {
      const found = collectAndroidAlertTexts(el.children);
      if (found.length > 0) {
        return found;
      }
    }
  }
  return texts;
}

function collectTextValues(elements: UIElement[], texts: string[]): void {
  for (const el of elements) {
    if (el.type.includes('TextView') && el.value) {
      texts.push(el.value);
    }
    if (el.children) {
      collectTextValues(el.children, texts);
    }
  }
}

/**
 * Parse hierarchy XML, promoting children of invalid nodes to the nearest
 * parsed ancestor.
 *
 * @param xml - The raw hierarchy XML.
 * @returns The top-level elements (one per captured window root).
 */
export function parseAndroidHierarchy(xml: string): UIElement[] {
  const roots: UIElement[] = [];
  const stack: UIElement[][] = [roots];
  // The nearest parsed ancestor of each open tag; undefined at the top.
  const parents: (UIElement | undefined)[] = [undefined];

  // Matches all <node ...>, </node>, and <node .../> tags in document order
  const tagRegex = /<(\/?)node(?:\s+([^>]*?))?\s*(\/?)>/gu;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(xml)) !== null) {
    const isClosing = match[1] === '/';
    const attrs = match[2];
    const isSelfClosing = match[3] === '/';
    const parent = stack[stack.length - 1];

    if (isClosing) {
      if (stack.length > 1) {
        stack.pop();
        parents.pop();
      }
      continue;
    }

    const element = attrs ? parseNodeAttributes(attrs) : null;

    if (element) {
      if (!isSelfClosing) {
        element.children = [];
      }
      parent.push(element);
      setAndroidNodeInfo(element, {
        roots,
        parent: parents[parents.length - 1],
        ...parseHitTestAttributes(attrs),
      });
    }
    if (!isSelfClosing) {
      // Even invalid nodes need a frame, or their closing tag pops the parent.
      stack.push(element?.children ?? parent);
      parents.push(element ?? parents[parents.length - 1]);
    }
  }

  return roots;
}

/**
 * Read the attributes the tap hit test needs. The snapshot helper adds
 * `drawing-order`, `visible-to-user` and, on window roots, `window-*`; a
 * stock uiautomator dump has none of them.
 *
 * @param attrs - The raw attribute string of the tag.
 * @returns The hit-test data.
 */
function parseHitTestAttributes(attrs: string): {
  drawingOrder: number | undefined;
  visibleToUser: boolean;
  clickable: boolean;
  window: AndroidWindowInfo | undefined;
} {
  const get = (name: string): string | undefined =>
    attrs.match(new RegExp(`\\s${name}="([^"]*)"`, 'u'))?.[1];
  const drawingOrder = get('drawing-order');
  const windowType = get('window-type');
  const windowLayer = get('window-layer');
  const windowBounds = parseBounds(get('window-bounds'));
  return {
    drawingOrder:
      drawingOrder === undefined ? undefined : parseInt(drawingOrder, 10),
    visibleToUser: get('visible-to-user') !== 'false',
    clickable: get('clickable') === 'true',
    window:
      windowType !== undefined && windowLayer !== undefined && windowBounds
        ? {
            type: parseInt(windowType, 10),
            layer: parseInt(windowLayer, 10),
            bounds: windowBounds,
          }
        : undefined,
  };
}

/**
 * @param bounds - Bounds in the `[x1,y1][x2,y2]` format.
 * @returns The frame, or undefined when missing or malformed.
 */
function parseBounds(
  bounds: string | undefined,
): UIElement['frame'] | undefined {
  const match = bounds?.match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/u);
  if (!match) {
    return undefined;
  }
  const [x1, y1, x2, y2] = match.slice(1).map((value) => parseInt(value, 10));
  return {
    x: x1,
    y: y1,
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1),
  };
}

/**
 * Parse one node. Off-screen views can have negative or inverted bounds.
 *
 * @param attrs - The raw attribute string of the tag.
 * @returns The element, or null when `bounds` is missing or malformed.
 */
export function parseNodeAttributes(attrs: string): UIElement | null {
  const get = (name: string): string | undefined => {
    const attrMatch = attrs.match(new RegExp(`${name}="([^"]*)"`, 'u'));
    return attrMatch?.[1] || undefined;
  };

  const boundsStr = get('bounds');
  if (!boundsStr) {
    return null;
  }

  // bounds format: [x1,y1][x2,y2]; any coordinate can be negative.
  const boundsMatch = boundsStr.match(
    /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/u,
  );
  if (!boundsMatch) {
    return null;
  }

  const x1 = parseInt(boundsMatch[1], 10);
  const y1 = parseInt(boundsMatch[2], 10);
  const x2 = parseInt(boundsMatch[3], 10);
  const y2 = parseInt(boundsMatch[4], 10);

  return {
    type: get('class') ?? 'Unknown',
    label: get('content-desc') || undefined,
    value: get('text') || undefined,
    identifier: get('resource-id') || undefined,
    frame: {
      x: x1,
      y: y1,
      width: Math.max(0, x2 - x1),
      height: Math.max(0, y2 - y1),
    },
    enabled: get('enabled') !== 'false',
  };
}
