import { execFile as execFileCb, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { IdbConnection } from './idb-connection.js';
import { classifyIdbFailure, IdbUnavailableError } from './idb-errors.js';
import { mapGuestElement } from './idb-guest-tree.js';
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
  WindowSize,
} from './types.js';
import { findAlertButton, NO_ALERT_MESSAGE } from '../utils/alert-labels.js';
import {
  findElement,
  findAncestors,
  describeElement,
  computeSwipeEnd,
  visibleCenter,
} from '../utils/element.js';
import { execStrict, exec } from '../utils/exec.js';
import type { ExecSecret } from '../utils/exec.js';
import { hitsTarget, TargetObscuredError } from '../utils/hit-test.js';
import {
  hardenArtifactFile,
  resolveArtifactPath,
} from '../utils/output-path.js';
import {
  chooseAxApi,
  idbSupportsApiSelection,
  idbSupportsCompleteDescribe,
  idbSupportsNestedDescribe,
  resolveIdbPath,
} from '../utils/platform.js';
import { scrollUntilInViewport } from '../utils/scroll.js';
import { stopChildProcess } from '../utils/stop-child-process.js';
import { pollForElement } from '../utils/wait-for-element.js';

/**
 * USB HID keyboard usage IDs. `idb ui key` takes these integers, not key
 * names (idb 1.7: "argument key: invalid int value: 'RETURN'").
 */
const HID_KEY = {
  a: 4,
  return: 40,
  backspace: 42,
} as const;

/**
 * Whether the software keyboard is on screen: an element whose type is
 * exactly `Keyboard`. (React Native's `KeyboardControllerView` is a
 * full-screen container that is always present, so a substring match on the
 * type is wrong.)
 *
 * @param elements - The snapshot hierarchy.
 * @returns True when a keyboard element is present.
 */
function hasKeyboard(elements: UIElement[]): boolean {
  return elements.some(
    (element) =>
      element.type === 'Keyboard' ||
      (element.children !== undefined && hasKeyboard(element.children)),
  );
}

/** `idb describe --json` printed something that is not JSON. */
class InvalidDescribeJsonError extends Error {
  constructor(udid: string, raw: string) {
    super(
      `idb describe returned invalid JSON for device ${udid}: ${raw.slice(0, 200)}`,
    );
    this.name = 'InvalidDescribeJsonError';
  }
}

/** `idb ui describe-all` printed something that is not an accessibility tree. */
class InvalidAxTreeError extends Error {
  constructor(api: 'ax' | 'axbridge' | null, raw: string) {
    super(
      `idb ui describe-all${api ? ` --api ${api}` : ''} returned no ` +
        `accessibility tree: ${raw.slice(0, 200)}`,
    );
    this.name = 'InvalidAxTreeError';
  }
}

/**
 * Guest `error_kind` answers that every later read on the connection would
 * get too: a request this reader does not accept, or a reader that cannot
 * bind its frameworks or do the read on this simulator.
 */
const PERMANENT_GUEST_FAILURES = new Set([
  'bad_request',
  'reader_unavailable',
  'capability_unavailable',
]);

/** The companion's guest reader could not run, or answered without a tree. */
class GuestReadError extends Error {
  readonly kind: string | undefined;

  /** Whether every later read on this connection would fail the same way. */
  readonly permanent: boolean;

  constructor(
    kind: unknown,
    message: unknown,
    permanent = typeof kind === 'string' && PERMANENT_GUEST_FAILURES.has(kind),
  ) {
    super(
      `Guest accessibility read failed: ${typeof message === 'string' ? message : 'no tree'}`,
    );
    this.name = 'GuestReadError';
    this.kind = typeof kind === 'string' ? kind : undefined;
    this.permanent = permanent;
  }
}

/**
 * The idb companion's bundled in-simulator accessibility reader, and the
 * `simctl` that runs it.
 */
type GuestReader = { reader: string; simctl: string };

export class IdbBackend implements DeviceBackend {
  readonly kind = 'idb' as const;

  readonly platform = 'ios' as const;

  #connected = false;

  #connecting: Promise<void> | undefined;

  #disposed = false;

  #disposing: Promise<void> | undefined;

  #reconnecting: Promise<void> | undefined;

  #probed = false;

  /** Incremented on every successful connect; detects reconnects by others. */
  #generation = 0;

  readonly #connection: IdbConnection;

  readonly #udid: string;

  #idbPath = 'idb';

  #idbSupportsApi = false;

  #idbSupportsNested = false;

  /**
   * Whether to request `describe-all --format complete`. Set from the client's
   * help text; cleared when the companion answers such a request in an older
   * format (it predates format selection).
   */
  #idbSupportsComplete = false;

  /**
   * Resolved on every connect; undefined when the companion has none, or
   * after a read failure that every later read would repeat.
   */
  #guest: GuestReader | undefined;

  /** Whether the missing guest reader was already reported on stderr. */
  #guestMissingReported = false;

  #recordingProcess: ChildProcess | null = null;

  #recordingPath: string | null = null;

  #stoppingRecording: Promise<string> | undefined;

  /**
   * `idb describe --json` of the current connection: OS version (for the
   * describe-all API order) and screen size. Read once per connection, because
   * every read is an idb process (~0.25 s) and both values are fixed while the
   * simulator stays booted. Cleared on every (re)connect. A rotation while
   * connected is not detected; reconnect after rotating.
   */
  #describeCache: Promise<Record<string, unknown>> | undefined;

  /**
   * The hierarchy of the most recent `snapshot()`. `waitForElement` returns
   * an element from it by reference, so `tapElement(query, { element })` can
   * recover the element's ancestors without another snapshot. Identity-based:
   * an element copied or taken from another snapshot finds no ancestors.
   */
  #lastHierarchy: UIElement[] | undefined;

  constructor(udid: string) {
    this.#udid = udid;
    this.#connection = new IdbConnection(udid);
  }

  async ensureConnected(): Promise<void> {
    if (this.#disposed) {
      throw new Error('IDB backend has been disposed');
    }
    // Never start a second connection while a reconnect owns the companion.
    await this.#reconnecting?.catch(() => undefined);
    if (this.#connected && !this.#connection.alive) {
      // The private companion exited after readiness (crash, simulator
      // shutdown, idle shutdown, external kill). Start a fresh one.
      await this.reconnect();
      return;
    }
    if (this.#connected) {
      return;
    }

    this.#connecting ??= this.#connect();
    await this.#connecting;
    if (this.#disposed) {
      throw new Error('IDB backend has been disposed');
    }
  }

  /**
   * Replace this backend's private companion with a fresh one. Concurrent
   * callers share one reconnect. Only the companion owned by this backend is
   * stopped; shared companions and other sessions are not touched.
   */
  async reconnect(): Promise<void> {
    if (this.#disposed) {
      throw new Error('IDB backend has been disposed');
    }
    this.#reconnecting ??= (async (): Promise<void> => {
      await this.#connecting?.catch(() => undefined);
      this.#connected = false;
      this.#connecting = undefined;
      await this.#connection.dispose();
      if (this.#disposed) {
        return;
      }
      this.#connecting = this.#connect();
      await this.#connecting;
    })().finally(() => {
      this.#reconnecting = undefined;
    });
    await this.#reconnecting;
    if (this.#disposed) {
      throw new Error('IDB backend has been disposed');
    }
  }

  async #connect(): Promise<void> {
    try {
      if (!this.#probed) {
        this.#idbPath = await resolveIdbPath();
        [
          this.#idbSupportsApi,
          this.#idbSupportsNested,
          this.#idbSupportsComplete,
        ] = await Promise.all([
          idbSupportsApiSelection(this.#idbPath),
          idbSupportsNestedDescribe(this.#idbPath),
          idbSupportsCompleteDescribe(this.#idbPath),
        ]);
        this.#probed = true;
      }
      await this.#connection.connect(this.#idbPath);
      [, this.#guest] = await Promise.all([
        this.#enableSimulatorAccessibility(),
        resolveGuestReader(this.#connection.executable).catch(
          (error: unknown) => {
            this.#reportGuestMissing(error);
            return undefined;
          },
        ),
      ]);
      this.#describeCache = undefined;
      this.#generation += 1;
      this.#connected = true;
    } catch (error) {
      // Best-effort cleanup: a failed stop must not hide the connect error.
      await this.#connection.dispose().catch(() => undefined);
      this.#connecting = undefined;
      throw error;
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#disposing ??= (async (): Promise<void> => {
      await this.#reconnecting?.catch(() => undefined);
      await this.#connecting?.catch(() => undefined);
      const errors: unknown[] = [];
      // Finalize the recording while its companion can still serve it.
      if (this.#recordingProcess) {
        await this.stopScreenRecording().catch((error: unknown) =>
          errors.push(error),
        );
      }
      await this.#connection
        .dispose()
        .catch((error: unknown) => errors.push(error));
      this.#connected = false;
      if (errors.length) {
        this.#disposing = undefined;
        throw new AggregateError(errors, 'IDB backend disposal failed');
      }
    })();
    await this.#disposing;
  }

  async #execStrict(
    command: string,
    args: string[],
    secret?: ExecSecret,
  ): Promise<string> {
    if (command !== this.#idbPath) {
      return execStrict(command, args, { secret });
    }
    return this.#idb(args, async () =>
      execStrict(command, args, { env: this.#connection.env, secret }),
    );
  }

  /**
   * Run one idb command through this backend's private companion and recover
   * once from a lost companion or an invalidated simulator HID connection:
   * classify the failure, start a fresh private companion, and send the
   * command once more.
   *
   * The companion refuses the HID event that hits an invalidated dtuhidd
   * connection, so that event was not delivered, and an unreachable companion
   * received nothing. When the HID connection was already stale (the observed
   * failure), the first event fails and the resend is safe. If the simulator
   * died partway through a multi-event command (`ui text`, `ui swipe`), a
   * leading part of it may already have landed. When delivery is uncertain
   * (`StatusCode.UNAVAILABLE`), only read-only commands are resent. A command
   * is never resent after the backend is disposed.
   *
   * @param args - The idb arguments (used to decide whether a resend is safe).
   * @param run - Sends the command once; rejects when it fails.
   * @returns The output of the first successful run.
   */
  async #idb(args: string[], run: () => Promise<string>): Promise<string> {
    if (!this.#connected || !this.#connection.alive) {
      // The companion died (or a reconnect failed) since this method's own
      // ensureConnected(); start a fresh one before sending.
      await this.ensureConnected();
    }
    const generation = this.#generation;
    const first = await attempt(run);
    const failure =
      first.text === undefined ? undefined : classifyIdbFailure(first.text);
    if (!failure) {
      return first.settle();
    }
    const resend = failure.notDelivered || !isMutatingIdbCommand(args);
    try {
      if (this.#generation === generation) {
        await this.reconnect();
      } else {
        // A concurrent call already replaced the companion; use the new one.
        await this.ensureConnected();
      }
    } catch (error) {
      if (this.#disposed) {
        throw interrupted(first);
      }
      throw new IdbUnavailableError(
        'IDB_COMPANION_UNAVAILABLE',
        this.#udid,
        error instanceof Error ? error.message : String(error),
        { cause: error, mayHaveRun: !resend },
      );
    }
    if (this.#disposed) {
      // Disposal started while another call's reconnect was finishing.
      throw interrupted(first);
    }
    if (!resend) {
      throw new IdbUnavailableError(
        failure.code,
        this.#udid,
        first.text ?? '',
        {
          cause: first.error,
          mayHaveRun: true,
        },
      );
    }
    const second = await attempt(run);
    const again =
      second.text === undefined ? undefined : classifyIdbFailure(second.text);
    if (!again) {
      return second.settle();
    }
    throw new IdbUnavailableError(again.code, this.#udid, second.text ?? '', {
      cause: second.error,
    });
  }

  /**
   * Say once on stderr (off the MCP stdio transport) that the companion has
   * no guest reader, so a deep screen that comes back partial has a known
   * cause.
   *
   * @param error - Why the guest reader was not found.
   */
  #reportGuestMissing(error: unknown): void {
    if (this.#guestMissingReported) {
      return;
    }
    this.#guestMissingReported = true;
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `idb snapshot: the idb-companion guest reader is unavailable (${reason}). ` +
        'It needs idb-companion 1.7.1 or later. Snapshots use ' +
        '`idb ui describe-all`, which cannot read screens deeper than about ' +
        '62 levels.',
    );
  }

  /**
   * Enable the simulator's software accessibility bridge, which `idb ui
   * describe-all` reads. React Native publishes its UI to this bridge; when
   * `ApplicationAccessibilityEnabled` is off, idb sees only native UIKit views
   * and an RN screen collapses to the app root node (a bottom sheet over it
   * appears as ~2 nodes). XCUITest backends avoid this because attaching a
   * test runner enables the bridge as a side effect; idb does not, so we set
   * it explicitly. The value is read when an app initializes accessibility, so
   * callers should launch/relaunch the app after connecting.
   *
   * The guest reader also turns on the simulator's accessibility automation
   * mode (`--automation-mode true` on each read). Like this preference, it is
   * a device-wide setting and stays on after the read. It is asked for on
   * every read, not once here: iOS turns it off for the whole simulator when
   * another accessibility client exits, and the reader only writes it when it
   * is off.
   */
  async #enableSimulatorAccessibility(): Promise<void> {
    try {
      await exec('xcrun', [
        'simctl',
        'spawn',
        this.#udid,
        'defaults',
        'write',
        'com.apple.Accessibility',
        'ApplicationAccessibilityEnabled',
        '-bool',
        'true',
      ]);
    } catch {
      // Best-effort: on hosts where the write is unavailable, keep the
      // connection usable for native views and coordinate taps.
    }
  }

  /**
   * Runs `idb describe --json`.
   *
   * @returns The parsed device description.
   */
  async #readDescribe(): Promise<Record<string, unknown>> {
    const raw = await this.#execStrict(this.#idbPath, [
      'describe',
      '--udid',
      this.#udid,
      '--json',
    ]);
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new InvalidDescribeJsonError(this.#udid, raw);
    }
  }

  /**
   * The cached `idb describe --json` of the current connection (see
   * `#describeCache`); reads it on first use. Concurrent first callers share
   * one read; a failed read is dropped from the cache so the next call
   * retries.
   *
   * @returns The parsed device description.
   */
  async #cachedDescribe(): Promise<Record<string, unknown>> {
    if (this.#describeCache) {
      return this.#describeCache;
    }
    const pending = this.#readDescribe();
    this.#describeCache = pending;
    pending.catch(() => {
      if (this.#describeCache === pending) {
        this.#describeCache = undefined;
      }
    });
    return pending;
  }

  /**
   * Reads the device description fresh. A successful read replaces the cache
   * that snapshots and taps use, unless the connection changed meanwhile;
   * until then, and after a failed read, they keep the cached description.
   *
   * @returns The device info.
   */
  async getDeviceInfo(): Promise<DeviceInfo> {
    await this.ensureConnected();
    const generation = this.#generation;
    const info = await this.#readDescribe();
    if (this.#generation === generation) {
      this.#describeCache = Promise.resolve(info);
    }
    return {
      platform: 'ios',
      deviceId: this.#udid,
      name: (info.name as string) ?? 'Unknown',
      osVersion: (info.os_version as string) ?? 'Unknown',
      state: (info.state as string) ?? 'Unknown',
    };
  }

  /**
   * Capture the UI hierarchy. On a simulator whose idb companion bundles the
   * guest reader, the tree is read inside the simulator with a per-node walk
   * (`view-hierarchy`, depth 100), which has no XCTest snapshot depth limit.
   * `raw` is then the mapped hierarchy as JSON (the guest's key order changes
   * between reads). When the guest read fails, or is not available, the
   * `idb ui describe-all` read below serves the snapshot; after a failed
   * guest read it adds an `ax-tree-fallback(from=guest,…)` warning.
   *
   * @returns The snapshot.
   */
  async snapshot(): Promise<SnapshotResult> {
    await this.ensureConnected();
    const guest = this.#guest;
    const screen = guest ? await this.#simulatorScreen() : undefined;
    if (!guest || !screen) {
      return this.#snapshotFromDescribeAll();
    }
    let read: { tree: Record<string, unknown>; truncated: boolean };
    try {
      read = await this.#guestRead(guest, screen);
    } catch (error) {
      if (error instanceof GuestReadError && error.permanent) {
        // Until the next connect; a busy app or a timeout is retried instead.
        this.#guest = undefined;
        console.error(
          `idb snapshot: ${error.message}. The guest reader is off until ` +
            'the next connect; snapshots use `idb ui describe-all`.',
        );
      }
      return this.#snapshotFromDescribeAll(error);
    }
    const hierarchy = [mapGuestElement(read.tree)];
    this.#lastHierarchy = hierarchy;
    return {
      platform: 'ios',
      hierarchy,
      raw: JSON.stringify(hierarchy),
      timestamp: Date.now(),
      ...(read.truncated && {
        warnings: [truncationWarning('guest', hierarchy)],
      }),
    };
  }

  /**
   * The screen size in points when the target is a simulator (the guest
   * reader runs only there), from the cached device description.
   *
   * @returns The screen size, or undefined for a physical device or an
   * unreadable description.
   */
  async #simulatorScreen(): Promise<WindowSize | undefined> {
    const info = await this.#cachedDescribe().catch(() => undefined);
    return info?.target_type === 'simulator' ? screenPoints(info) : undefined;
  }

  /**
   * Read the frontmost app's tree with the companion's guest reader.
   *
   * @param guest - The guest reader.
   * @param screen - The screen size; the reader picks the app at its centre.
   * @returns The tree root and whether the reader cut it.
   * @throws When the reader cannot run or answers without a tree.
   */
  async #guestRead(
    guest: GuestReader,
    screen: WindowSize,
  ): Promise<{ tree: Record<string, unknown>; truncated: boolean }> {
    // `exec`, not `#execStrict`: the reader runs through `simctl`, not the
    // companion socket, so companion recovery does not apply. On failure the
    // reader exits 1 and still prints its JSON answer.
    const { stdout } = await exec(
      guest.simctl,
      [
        'spawn',
        this.#udid,
        guest.reader,
        'accessibility',
        'describe',
        '--x',
        String(Math.round(screen.width / 2)),
        '--y',
        String(Math.round(screen.height / 2)),
        '--traversal',
        'view-hierarchy',
        '--max-depth',
        '100',
        '--max-nodes',
        '5000',
        '--automation-mode',
        'true',
      ],
      { timeoutMs: 6_000 },
    ).catch((error: unknown) => {
      // `simctl` itself could not be started.
      throw new GuestReadError(
        undefined,
        error instanceof Error ? error.message : String(error),
        true,
      );
    });
    // Not JSON: the reader was killed or timed out (`exec` reports both as
    // exit 1), which a later read can recover from.
    const answer = JSON.parse(stdout) as Record<string, unknown>;
    if (
      answer.ok !== true ||
      typeof answer.tree !== 'object' ||
      answer.tree === null
    ) {
      throw new GuestReadError(answer.error_kind, answer.error);
    }
    return {
      tree: answer.tree as Record<string, unknown>,
      truncated: answer.truncated === true,
    };
  }

  /**
   * Capture the UI hierarchy with `idb ui describe-all`. `axbridge` (iOS
   * 18+) can report a React Native container as one unlabelled view without
   * children (for example the MetaMask wallet home action row), so `ax` is
   * read at the same time and its identified elements missing from the
   * `axbridge` tree are added to it; when `axbridge` fails, that `ax` read
   * serves the snapshot. `raw` stays the output of the read that served it.
   *
   * When the idb client supports it, the read uses `--format complete`, which
   * also reports whether the companion cut the tree at its size bound; a cut
   * tree adds an `ax-tree-truncated` warning. A read served by a backend other
   * than the preferred one adds an `ax-tree-fallback` warning (both are
   * documented on `SnapshotResult.warnings`).
   *
   * @param guestError - Why the guest read failed, when it ran.
   * @returns The snapshot.
   */
  async #snapshotFromDescribeAll(
    guestError?: unknown,
  ): Promise<SnapshotResult> {
    const apis = await this.#describeAllApiOrder();
    // Best effort and without companion recovery: the main read handles that.
    // Output that is not a tree counts as a failed read, so the `ax` fallback
    // reads again instead of reusing it.
    const supplement =
      apis[0] === 'axbridge'
        ? execStrict(this.#idbPath, this.#describeAllArgs('ax'), {
            env: this.#connection.env,
          })
            .then((output) =>
              parseIdbDescribeAll(output).format === 'invalid'
                ? undefined
                : output,
            )
            .catch(() => undefined)
        : undefined;
    const { raw, api, read, preferredError } = await this.#describeAll(
      apis,
      supplement,
    );
    let { hierarchy } = read;
    const extra = await supplement;
    if (api === 'axbridge' && extra !== undefined) {
      hierarchy = addMissingIdentifiedElements(
        hierarchy,
        parseIdbHierarchy(extra),
      );
    }
    this.#lastHierarchy = hierarchy;
    const warnings: string[] = [];
    if (guestError !== undefined) {
      warnings.push(
        fallbackWarning('guest', api ?? 'describe-all', guestError),
      );
    } else if (apis[0] !== null && api !== null && api !== apis[0]) {
      warnings.push(fallbackWarning(apis[0], api, preferredError));
    }
    if (read.truncated) {
      warnings.push(truncationWarning(read.backend, read.hierarchy));
    }
    return {
      platform: 'ios',
      hierarchy,
      raw,
      timestamp: Date.now(),
      ...(warnings.length > 0 && { warnings }),
    };
  }

  /**
   * Arguments of `idb ui describe-all` for one accessibility backend.
   *
   * @param api - The `--api` value, or null to omit it.
   * @returns The idb arguments.
   */
  #describeAllArgs(api: 'ax' | 'axbridge' | null): string[] {
    const args = ['ui', 'describe-all', '--udid', this.#udid];
    if (api !== null) {
      args.push('--api', api);
    }
    // idb rejects --nested together with --format.
    if (this.#idbSupportsComplete) {
      args.push('--format', 'complete');
    } else if (this.#idbSupportsNested) {
      args.push('--nested');
    }
    return args;
  }

  /**
   * Run `idb ui describe-all` for one accessibility backend and parse it.
   * When `--format complete` was requested but the companion predates format
   * selection (it answers with a flat tree), stop requesting it and read
   * again in the format used before, so the tree keeps its nesting.
   *
   * @param api - The `--api` value, or null to omit it.
   * @param output - Output of this read already taken, instead of a new read.
   * @returns The raw output and the parsed read.
   * @throws {InvalidAxTreeError} When the output is not a tree.
   */
  async #describeAllOnce(
    api: 'ax' | 'axbridge' | null,
    output?: string,
  ): Promise<{ raw: string; read: IdbDescribeAll }> {
    const requestedComplete = this.#idbSupportsComplete;
    const raw =
      output ??
      (await this.#execStrict(this.#idbPath, this.#describeAllArgs(api)));
    const read = parseIdbDescribeAll(raw);
    if (read.format === 'invalid') {
      throw new InvalidAxTreeError(api, raw);
    }
    if (!requestedComplete || read.format !== 'legacy') {
      return { raw, read };
    }
    this.#idbSupportsComplete = false;
    return this.#describeAllOnce(api);
  }

  /**
   * Run `idb ui describe-all`, trying the version-appropriate accessibility
   * backend first and falling back to the others if it errors. This keeps
   * snapshots working across iOS 17-26 regardless of the user's idb client.
   *
   * @param apis - The `--api` values to try, in order.
   * @param supplement - The `ax` read already running, used as the `ax`
   * fallback when it returned a tree.
   * @returns The raw output of the first backend that succeeds, its parsed
   * read, that backend, and the preferred backend's error when a later one
   * served the read.
   * @throws When every attempted backend fails.
   */
  async #describeAll(
    apis: ('ax' | 'axbridge' | null)[],
    supplement?: Promise<string | undefined>,
  ): Promise<{
    raw: string;
    read: IdbDescribeAll;
    api: 'ax' | 'axbridge' | null;
    preferredError?: unknown;
  }> {
    let preferredError: unknown;
    let lastError: unknown;
    for (const [index, api] of apis.entries()) {
      try {
        const output = index > 0 && api === 'ax' ? await supplement : undefined;
        return {
          ...(await this.#describeAllOnce(api, output)),
          api,
          ...(index > 0 && { preferredError }),
        };
      } catch (error) {
        if (error instanceof IdbUnavailableError) {
          // Already reconnected and retried; another --api will not help.
          throw error;
        }
        if (index === 0) {
          preferredError = error;
        }
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('idb ui describe-all failed for all accessibility backends');
  }

  /**
   * Ordered `--api` values to attempt: the version preference, then the
   * complement; or a single `null` (omit `--api`) when the CLI lacks support.
   *
   * @returns The ordered `--api` attempts.
   */
  async #describeAllApiOrder(): Promise<('ax' | 'axbridge' | null)[]> {
    if (!this.#idbSupportsApi) {
      return [null];
    }
    const info = await this.#cachedDescribe();
    const osVersion = (info.os_version as string) ?? 'Unknown';
    const preferred = chooseAxApi(osVersion, true);
    const complement = preferred === 'axbridge' ? 'ax' : 'axbridge';
    return [preferred, complement];
  }

  /**
   * Tap the element that matches `query`. A caller-resolved
   * `options.element` (from `waitForElement`) is used without a new snapshot;
   * its ancestors still come from the most recent snapshot, so a tap whose
   * hit-test lands on the element's own container is accepted. An element
   * from another snapshot is not in this one: its ancestors are unknown, and
   * a hit larger than the element is refused. An element added from `ax` has
   * a guessed parent, so its ancestors are unknown too.
   *
   * @param query - The element to tap.
   * @param options - A caller-resolved element, to skip the snapshot.
   * @returns The tap result.
   */
  async tapElement(
    query: ElementQuery,
    options?: TapElementOptions,
  ): Promise<TapResult> {
    await this.ensureConnected();
    let element = options?.element;
    if (!element) {
      element =
        findElement((await this.snapshot()).hierarchy, query) ?? undefined;
    } else if (!this.#lastHierarchy) {
      // A caller-resolved element with no stored hierarchy: snapshot once, so
      // its ancestors are resolved against it (unknown when it is not in it)
      // instead of falling back to the flat label rule for a nested screen.
      await this.snapshot();
    }
    if (!element) {
      throw new Error(
        `Element not found: ${JSON.stringify(query)}\n` +
          'Use device_snapshot to inspect the current UI hierarchy.',
      );
    }

    // Read before getWindowSize(): it may take a snapshot, which would replace
    // the hierarchy the element was resolved from.
    const hierarchy = this.#lastHierarchy;
    const window = await this.getWindowSize();
    const { x, y } = visibleCenter(element, window);
    await this.#assertHittable(
      element,
      { x, y },
      // Identity-based: `null` when the element is not from that hierarchy (a
      // copy, or another snapshot), or when it was added from ax and so has a
      // guessed parent, so a larger hit is refused there.
      hitTestAncestors(hierarchy, element),
      window,
      hierarchy,
    );
    await this.tapCoordinates(x, y);

    return {
      success: true,
      x,
      y,
      targetDescription: describeElement(element),
    };
  }

  /**
   * Check that a tap at the point reaches the element, with one
   * `idb ui describe-point` (about 0.25 s). Throws when another element (an
   * overlay, a sheet, the keyboard) is on top. When the hit-test finds no
   * element, or the idb version cannot run it, the tap goes ahead: the check
   * only blocks taps it knows are wrong.
   *
   * @param element - The element to tap.
   * @param point - The tap point.
   * @param point.x - X in points.
   * @param point.y - Y in points.
   * @param ancestors - The element's ancestors in its snapshot, when known;
   * `null` when the element is not in the hierarchy it was checked against (a
   * copy, or another snapshot), or when it was added from `ax` (its parent is
   * a geometric guess). Lets a hit on the target's own container (a button
   * around the matched label) pass, while overlays and the keyboard are still
   * refused.
   * @param window - The window size, so a full-screen ancestor is never
   * mistaken for the target's container.
   * @param window.width - Window width in points.
   * @param window.height - Window height in points.
   * @param hierarchy - The hierarchy the element came from, when known, so a
   * hit that also matches an element off the ancestor chain is refused.
   * @throws {TargetObscuredError} When another element is at the point.
   */
  async #assertHittable(
    element: UIElement,
    point: { x: number; y: number },
    ancestors?: UIElement[] | null,
    window?: { width: number; height: number },
    hierarchy?: UIElement[],
  ): Promise<void> {
    if (!this.#idbSupportsApi) {
      return;
    }
    let raw: string;
    try {
      raw = await this.#execStrict(this.#idbPath, [
        'ui',
        'describe-point',
        String(point.x),
        String(point.y),
        '--api',
        'axbridge',
        '--json',
        '--udid',
        this.#udid,
      ]);
    } catch (error) {
      if (error instanceof IdbUnavailableError) {
        throw error;
      }
      // "found no element at (x, y)" and other hit-test failures: unknown,
      // not obscured.
      return;
    }
    let hit: UIElement;
    try {
      hit = mapIdbElement(JSON.parse(raw) as Record<string, unknown>);
    } catch {
      return;
    }
    if (!hitsTarget(element, hit, ancestors, window, hierarchy)) {
      throw new TargetObscuredError(element, hit, point);
    }
  }

  async getElementText(query: ElementQuery): Promise<string> {
    await this.ensureConnected();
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
    await this.ensureConnected();
    await this.#execStrict(this.#idbPath, [
      'ui',
      'tap',
      String(x),
      String(y),
      '--udid',
      this.#udid,
    ]);
  }

  /**
   * Replaces the content of the focused text field with `text`.
   *
   * Clears first with select-all (Command+A) and Backspace, both through
   * strict execution so a failed clear rejects instead of appending to the
   * old value. On an empty field the two keys do nothing.
   *
   * Empty text stops after the clear: `idb ui text ""` exits 1 with
   * "Request was not sent", and the field is already empty. This matches the
   * ADB backend.
   *
   * @param text - The text to type.
   */
  async typeText(text: string): Promise<void> {
    await this.ensureConnected();
    await this.#execStrict(this.#idbPath, [
      'ui',
      'key',
      String(HID_KEY.a),
      '--command',
      '--udid',
      this.#udid,
    ]);
    await this.#execStrict(this.#idbPath, [
      'ui',
      'key',
      String(HID_KEY.backspace),
      '--udid',
      this.#udid,
    ]);
    if (text.length === 0) {
      return;
    }
    await this.#execStrict(
      this.#idbPath,
      ['ui', 'text', text, '--udid', this.#udid],
      text,
    );
  }

  async swipe(
    direction: 'up' | 'down' | 'left' | 'right',
    startX?: number,
    startY?: number,
    distance?: number,
  ): Promise<void> {
    await this.ensureConnected();
    const windowSize = await this.getWindowSize();
    await this.#swipe(direction, windowSize, startX, startY, distance);
  }

  async #swipe(
    direction: 'up' | 'down' | 'left' | 'right',
    { width, height }: WindowSize,
    startX?: number,
    startY?: number,
    distance?: number,
  ): Promise<void> {
    const sx = startX ?? Math.round(width / 2);
    const sy = startY ?? Math.round(height / 2);
    // Without an explicit duration the idb client sends duration=0 and the
    // companion delivers the interpolated touch sequence as a zero-delay
    // burst, which iOS does not process as a scroll (it reads as a tap at the
    // start point). 0.3s mirrors the Android backend's `input swipe` duration.
    const durationSeconds = 0.3;
    // Default to 40% of the swipe-axis dimension so the default endpoint
    // stays clear of the screen edges on any supported device size.
    const d =
      distance ??
      Math.max(
        1,
        Math.round(
          (direction === 'up' || direction === 'down' ? height : width) * 0.4,
        ),
      );
    let [endX, endY] = computeSwipeEnd(sx, sy, direction, d);
    if (distance === undefined) {
      // The caller did not pin the endpoint; keep the computed one inside the
      // viewport even when explicit start coordinates leave little room.
      endX = Math.min(Math.max(endX, 1), width - 2);
      endY = Math.min(Math.max(endY, 1), height - 2);
    }

    await this.#execStrict(this.#idbPath, [
      'ui',
      'swipe',
      String(sx),
      String(sy),
      String(endX),
      String(endY),
      '--duration',
      String(durationSeconds),
      '--udid',
      this.#udid,
    ]);
  }

  async waitForElement(
    query: ElementQuery,
    timeoutMs = 10_000,
    intervalMs = 500,
  ): Promise<UIElement> {
    return pollForElement(
      async () =>
        this.snapshot().catch((error: unknown) => {
          // One read without a tree (an app still launching) is not the end
          // of the wait: count it as a read that did not find the element.
          if (error instanceof InvalidAxTreeError) {
            return {
              platform: 'ios',
              hierarchy: [],
              raw: '',
              timestamp: Date.now(),
            };
          }
          throw error;
        }),
      query,
      timeoutMs,
      intervalMs,
    );
  }

  async getAppState(bundleId: string): Promise<AppStateResult> {
    await this.ensureConnected();
    try {
      const raw = await this.#execStrict(this.#idbPath, [
        'list-apps',
        '--udid',
        this.#udid,
      ]);

      for (const line of raw.trim().split('\n')) {
        if (line.includes(bundleId)) {
          // `idb list-apps` rows are:
          // bundle_id | name | install_type | architectures |
          // process_state | debuggable | pid=<pid>
          // (the pid column is `pid=<n>` only when the app is running,
          // `pid=None` otherwise).
          const parts = line.split('|').map((s) => s.trim());
          const pidField = parts[6] ?? '';
          const pid = pidField.startsWith('pid=')
            ? Number.parseInt(pidField.slice(4), 10)
            : Number.NaN;
          return {
            bundleId,
            state: parts[4] ?? 'Unknown',
            pid: Number.isNaN(pid) ? undefined : pid,
          };
        }
      }

      return { bundleId, state: 'Not Installed' };
    } catch {
      return this.#getAppStateViaSimctl(bundleId);
    }
  }

  async #getAppStateViaSimctl(bundleId: string): Promise<AppStateResult> {
    const result = await exec('xcrun', ['simctl', 'listapps', this.#udid]);
    if (result.exitCode === 0 && result.stdout.includes(bundleId)) {
      return { bundleId, state: 'Running' };
    }
    return { bundleId, state: 'Not Installed' };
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
    await this.ensureConnected();
    const path = resolveArtifactPath(outputPath, 'screenshot');
    await this.#execStrict(this.#idbPath, [
      'screenshot',
      path,
      '--udid',
      this.#udid,
    ]);
    hardenArtifactFile(path);
    if (options?.encode === false) {
      return { data: undefined, format: 'png', path };
    }
    const data = await readFile(path, 'base64');
    return { data, format: 'png', path };
  }

  async openApp(bundleId: string): Promise<void> {
    await this.ensureConnected();
    try {
      await this.#execStrict(this.#idbPath, [
        'launch',
        bundleId,
        '--udid',
        this.#udid,
      ]);
    } catch {
      await this.#execStrict('xcrun', [
        'simctl',
        'launch',
        this.#udid,
        bundleId,
      ]);
    }
  }

  async closeApp(bundleId: string): Promise<void> {
    await this.ensureConnected();
    try {
      await this.#execStrict(this.#idbPath, [
        'terminate',
        bundleId,
        '--udid',
        this.#udid,
      ]);
    } catch {
      await this.#execStrict('xcrun', [
        'simctl',
        'terminate',
        this.#udid,
        bundleId,
      ]);
    }
  }

  async pressButton(button: DeviceButton): Promise<void> {
    if (button === 'back') {
      throw Object.assign(
        new Error(
          "UNSUPPORTED_ON_IOS: iOS has no back button. Tap the screen's own " +
            'back control (usually top left) instead.',
        ),
        { code: 'UNSUPPORTED_ON_IOS' },
      );
    }
    await this.ensureConnected();
    const args =
      button === 'enter'
        ? ['ui', 'key', String(HID_KEY.return)]
        : ['ui', 'button', button === 'home' ? 'HOME' : 'LOCK'];
    await this.#execStrict(this.#idbPath, [...args, '--udid', this.#udid]);
  }

  /**
   * Hides the software keyboard by pressing Return, and does nothing when no
   * keyboard is shown. Return can also submit a single-field form.
   */
  async dismissKeyboard(): Promise<void> {
    await this.ensureConnected();
    const { hierarchy } = await this.snapshot();
    if (!hasKeyboard(hierarchy)) {
      return;
    }
    await this.#execStrict(this.#idbPath, [
      'ui',
      'key',
      String(HID_KEY.return),
      '--udid',
      this.#udid,
    ]);
  }

  async dismissAlert(accept: boolean): Promise<void> {
    await this.ensureConnected();
    const snap = await this.snapshot();
    const alert = findAlert(snap.hierarchy);
    if (!alert) {
      throw new Error(NO_ALERT_MESSAGE);
    }
    const button = findAlertButton(alert, accept);
    await this.tapElement(
      { label: button.label ?? button.value },
      { element: button },
    );
  }

  async getLogs(durationSeconds = 30, filter?: string): Promise<LogsResult> {
    await this.ensureConnected();
    const args = [
      'log',
      '--udid',
      this.#udid,
      '--',
      '--last',
      `${durationSeconds}s`,
    ];
    if (filter) {
      args.push('--predicate', `eventMessage CONTAINS "${filter}"`);
    }
    const raw = await this.#execStrict(this.#idbPath, args);
    const entries = raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => ({
        timestamp: line.substring(0, 31).trim(),
        level: 'info',
        message: line.substring(31).trim(),
      }));
    return { entries, source: 'idb log' };
  }

  async longPress(query: ElementQuery, durationMs = 1000): Promise<TapResult> {
    await this.ensureConnected();
    const snap = await this.snapshot();
    const element = findElement(snap.hierarchy, query);
    if (!element) {
      throw new Error(
        `Element not found: ${JSON.stringify(query)}\n` +
          'Use device_snapshot to inspect the current UI hierarchy.',
      );
    }

    const window = await this.getWindowSize();
    const { x: cx, y: cy } = visibleCenter(element, window);
    await this.#assertHittable(
      element,
      { x: cx, y: cy },
      hitTestAncestors(snap.hierarchy, element),
      window,
      snap.hierarchy,
    );
    await this.#execStrict(this.#idbPath, [
      'ui',
      'tap',
      String(cx),
      String(cy),
      '--duration',
      String(durationMs / 1000),
      '--udid',
      this.#udid,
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
    await this.ensureConnected();
    const windowSize = await this.getWindowSize();
    return scrollUntilInViewport(
      {
        snapshot: async () => this.snapshot(),
        windowSize,
        swipe: async (finger) => this.#swipe(finger, windowSize),
      },
      query,
      direction,
      maxAttempts,
    );
  }

  async getAlertText(): Promise<string> {
    await this.ensureConnected();
    const snap = await this.snapshot();
    const texts = collectAlertTexts(snap.hierarchy);
    if (texts.length === 0) {
      throw new Error(
        'No alert is currently displayed.\n' +
          'Use device_snapshot to inspect the current UI hierarchy.',
      );
    }
    return texts.join('\n');
  }

  async getWindowSize(): Promise<WindowSize> {
    await this.ensureConnected();
    // Transport errors throw; only a non-JSON description falls back to the
    // snapshot.
    const info = await this.#cachedDescribe().catch((error: unknown) => {
      if (error instanceof InvalidDescribeJsonError) {
        return undefined;
      }
      throw error;
    });
    const points = info && screenPoints(info);
    if (points) {
      return points;
    }
    const snap = await this.snapshot();
    if (snap.hierarchy.length > 0) {
      const root = snap.hierarchy[0];
      if (root.frame.width > 0 && root.frame.height > 0) {
        return { width: root.frame.width, height: root.frame.height };
      }
    }
    throw new Error('Unable to determine window size from device');
  }

  async getContexts(): Promise<string[]> {
    return ['NATIVE_APP'];
  }

  async setContext(context: string): Promise<void> {
    if (context === 'NATIVE_APP') {
      return;
    }
    throw new Error(
      'Context switching requires Appium backend. IDB only supports NATIVE_APP.',
    );
  }

  async getClipboard(): Promise<string> {
    await this.ensureConnected();
    return this.#execStrict('xcrun', ['simctl', 'pbpaste', this.#udid]);
  }

  async setClipboard(text: string): Promise<void> {
    await this.ensureConnected();
    await new Promise<void>((resolve, reject) => {
      const proc = execFileCb(
        'xcrun',
        ['simctl', 'pbcopy', this.#udid],
        { timeout: 30_000 },
        (error) => (error ? reject(new Error(error.message)) : resolve()),
      );
      proc.stdin?.end(text);
    });
  }

  async startScreenRecording(outputPath?: string): Promise<void> {
    await this.ensureConnected();
    if (this.#recordingProcess) {
      throw new Error('Screen recording is already in progress');
    }
    const path = resolveArtifactPath(outputPath, 'recording');
    this.#recordingPath = path;
    this.#recordingProcess = spawn(
      this.#idbPath,
      ['record-video', path, '--udid', this.#udid],
      { env: this.#connection.env },
    );
    this.#recordingProcess.on('error', () => {
      this.#recordingProcess = null;
      this.#recordingPath = null;
    });
    this.#recordingProcess.stdout?.resume();
    this.#recordingProcess.stderr?.resume();
  }

  async stopScreenRecording(): Promise<string> {
    if (this.#stoppingRecording) {
      return this.#stoppingRecording;
    }
    if (!this.#recordingProcess || !this.#recordingPath) {
      throw new Error('No screen recording in progress');
    }
    const path = this.#recordingPath;
    const child = this.#recordingProcess;
    this.#stoppingRecording = (async (): Promise<string> => {
      await stopChildProcess(child, 'SIGINT');
      this.#recordingProcess = null;
      this.#recordingPath = null;
      hardenArtifactFile(path);
      return path;
    })();
    try {
      return await this.#stoppingRecording;
    } finally {
      this.#stoppingRecording = undefined;
    }
  }
}

/**
 * The screen size in logical points from `idb describe --json`. Gestures and
 * accessibility frames are in points, while `width`/`height` are hardware
 * pixels.
 *
 * @param info - The device description.
 * @returns The size, or undefined when the description has none.
 */
function screenPoints(info: Record<string, unknown>): WindowSize | undefined {
  const dims = info.screen_dimensions as
    | {
        // eslint-disable-next-line @typescript-eslint/naming-convention -- idb wire field
        width_points?: number;
        // eslint-disable-next-line @typescript-eslint/naming-convention -- idb wire field
        height_points?: number;
      }
    | undefined;
  return dims?.width_points && dims?.height_points
    ? { width: dims.width_points, height: dims.height_points }
    : undefined;
}

/**
 * The guest reader bundled with the idb companion
 * (`<keg>/libexec/Resources/SimulatorFrameworkBridge-iOS`) and the `simctl`
 * path that spawns it.
 *
 * @param companion - The companion executable, as `IdbConnection` found it.
 * @returns The reader.
 * @throws When this companion has none (before 1.6.5 it is named
 * `SimulatorFrameworkBridge`) or `simctl` cannot be found.
 */
async function resolveGuestReader(companion: string): Promise<GuestReader> {
  const path = companion.includes('/')
    ? companion
    : (await execStrict('which', [companion])).trim();
  const reader = join(
    dirname(await realpath(path)),
    '..',
    'libexec',
    'Resources',
    'SimulatorFrameworkBridge-iOS',
  );
  await access(reader, constants.X_OK);
  const simctl = (await execStrict('xcrun', ['-f', 'simctl'])).trim();
  return { reader, simctl };
}

type Attempt<Result> = {
  text: string | undefined;
  error: unknown;
  settle: () => Result;
};

async function attempt<Result>(
  run: () => Promise<Result>,
): Promise<Attempt<Result>> {
  try {
    const value = await run();
    return { text: undefined, error: undefined, settle: () => value };
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      error,
      settle: (): never => {
        throw error;
      },
    };
  }
}

/**
 * The error for a failed first attempt when the backend was disposed before
 * the recovery could run. Disposal is a teardown, not a device fault, so the
 * command is not resent and no device remediation is given.
 *
 * @param first - The failed first attempt.
 * @returns The error to throw.
 */
function interrupted<Result>(first: Attempt<Result>): Error {
  return new Error(
    'IDB command interrupted: the backend was disposed during the call',
    { cause: first.error },
  );
}

/** Top-level idb commands that only read device state. */
const READ_ONLY_COMMANDS = new Set([
  'describe',
  'list-apps',
  'screenshot',
  'log',
]);

/** `idb ui` subcommands that only read device state. */
const READ_ONLY_UI_COMMANDS = new Set([
  'describe-all',
  'describe-point',
  'describe',
  'wait',
]);

/**
 * Whether an idb command can change the device (a resend could repeat it).
 * Only commands listed as read-only are safe; any other command, including
 * one added later, counts as mutating.
 *
 * @param args - The idb arguments.
 * @returns False only for known read-only commands.
 */
function isMutatingIdbCommand(args: string[]): boolean {
  const [command = '', subcommand = ''] = args;
  if (command === 'ui') {
    return !READ_ONLY_UI_COMMANDS.has(subcommand);
  }
  return !READ_ONLY_COMMANDS.has(command);
}

function isAlertContainer(element: UIElement): boolean {
  return (
    element.type === 'Alert' ||
    element.type === 'Sheet' ||
    element.type.includes('Alert')
  );
}

function findAlert(elements: UIElement[]): UIElement | undefined {
  for (const el of elements) {
    const found = isAlertContainer(el) ? el : findAlert(el.children ?? []);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function collectAlertTexts(elements: UIElement[]): string[] {
  const texts: string[] = [];
  for (const el of elements) {
    if (isAlertContainer(el)) {
      collectTextsFromChildren(el.children ?? [], texts);
      return texts;
    }
    if (el.children) {
      const found = collectAlertTexts(el.children);
      if (found.length > 0) {
        return found;
      }
    }
  }
  return texts;
}

function collectTextsFromChildren(
  elements: UIElement[],
  texts: string[],
): void {
  for (const el of elements) {
    if (el.type === 'StaticText' || el.type === 'TextView') {
      const text = el.value ?? el.label;
      if (text) {
        texts.push(text);
      }
    }
    if (el.children) {
      collectTextsFromChildren(el.children, texts);
    }
  }
}

/** One parsed `idb ui describe-all` read. */
type IdbDescribeAll = {
  hierarchy: UIElement[];
  /**
   * `complete`: the `--format complete` document; `legacy`: a flat or nested
   * tree; `invalid`: not JSON, or JSON that is neither an array nor an object.
   */
  format: 'complete' | 'legacy' | 'invalid';
  /** `--format complete` only: the companion cut the tree at its bound. */
  truncated: boolean;
  /**
   * `--format complete` only: the backend that served the read, when the
   * document names one.
   */
  backend?: string;
};

/**
 * Parse any `idb ui describe-all` output: the `--format complete` document
 * (`{ backend, elements, truncated, screen, … }`, whose `elements` is the
 * nested tree), or a flat or nested tree. Legacy object roots expose their
 * children at the top level; array roots keep their tree shape.
 *
 * @param raw - The raw stdout of `idb ui describe-all`.
 * @returns The read; its hierarchy is a `raw` element when parsing fails
 * (`snapshot` refuses such a read with `InvalidAxTreeError`).
 */
export function parseIdbDescribeAll(raw: string): IdbDescribeAll {
  const invalid: IdbDescribeAll = {
    hierarchy: [
      {
        type: 'raw',
        label: raw.slice(0, 200),
        frame: { x: 0, y: 0, width: 0, height: 0 },
        enabled: true,
      },
    ],
    format: 'invalid',
    truncated: false,
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid;
  }
  if (Array.isArray(parsed)) {
    return {
      hierarchy: parsed.map(mapIdbElement),
      format: 'legacy',
      truncated: false,
    };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return invalid;
  }
  const root = parsed as Record<string, unknown>;
  // Same test as idb's own (`_warn_if_complete_downgraded`): only the
  // complete document has a `backend` key.
  if ('backend' in root) {
    return {
      hierarchy: Array.isArray(root.elements)
        ? root.elements.map(mapIdbElement)
        : [],
      format: 'complete',
      truncated: root.truncated === true,
      ...(typeof root.backend === 'string' &&
        root.backend !== '' && { backend: root.backend }),
    };
  }
  const hierarchy =
    Array.isArray(root.children) && root.children.length > 0
      ? root.children.map(mapIdbElement)
      : [mapIdbElement(root)];
  return { hierarchy, format: 'legacy', truncated: false };
}

/**
 * Parse any `idb ui describe-all` output into a hierarchy (see
 * `parseIdbDescribeAll`).
 *
 * @param raw - The raw stdout of `idb ui describe-all`.
 * @returns The hierarchy, or a `raw` element when parsing fails.
 */
export function parseIdbHierarchy(raw: string): UIElement[] {
  return parseIdbDescribeAll(raw).hierarchy;
}

/**
 * The `ax-tree-truncated` warning of a cut read (format documented on
 * `SnapshotResult.warnings`).
 *
 * @param backend - The backend that served the read, when reported.
 * @param hierarchy - The tree the read returned.
 * @returns The warning.
 */
function truncationWarning(
  backend: string | undefined,
  hierarchy: UIElement[],
): string {
  const { depth, nodes } = treeSize(hierarchy);
  const details = [
    ...(backend ? [`backend=${backend}`] : []),
    `depth=${depth}`,
    `nodes=${nodes}`,
  ];
  return `ax-tree-truncated(${details.join(',')})`;
}

/** The idb error text when the app does not answer an accessibility request. */
const NOT_RESPONDING = 'did not respond to an accessibility request';

/**
 * The `ax-tree-fallback` warning of a read served by a backend other than the
 * preferred one (format documented on `SnapshotResult.warnings`).
 *
 * @param from - The preferred reader: `guest` or an `--api`.
 * @param to - The `--api` that served the read, or `describe-all` when the
 * idb client cannot select one.
 * @param error - The preferred reader's error.
 * @returns The warning.
 */
function fallbackWarning(
  from: 'guest' | 'ax' | 'axbridge',
  to: 'describe-all' | 'ax' | 'axbridge',
  error: unknown,
): string {
  const text = error instanceof Error ? error.message : String(error);
  const reason =
    text.includes(NOT_RESPONDING) ||
    (error instanceof GuestReadError &&
      error.kind === 'application_not_responding')
      ? 'not-responding'
      : 'error';
  return `ax-tree-fallback(from=${from},to=${to},reason=${reason})`;
}

/**
 * The deepest level (top-level elements are level 1) and the element count of
 * a tree.
 *
 * @param elements - The tree.
 * @returns Its depth and node count.
 */
function treeSize(elements: UIElement[]): { depth: number; nodes: number } {
  let depth = 0;
  let nodes = 0;
  const stack = elements.map((element) => ({ element, level: 1 }));
  for (let next = stack.pop(); next; next = stack.pop()) {
    nodes += 1;
    depth = Math.max(depth, next.level);
    for (const child of next.element.children ?? []) {
      stack.push({ element: child, level: next.level + 1 });
    }
  }
  return { depth, nodes };
}

/**
 * Elements that `addMissingIdentifiedElements` added to a snapshot, by
 * identity. Their parent in the merged hierarchy is a geometric guess (the
 * smallest element whose frame contains them), not the accessibility tree's
 * parent, so the ancestor chain cannot prove that a larger hit is their own
 * container. Tap and long press treat their ancestors as unknown instead. A
 * `WeakSet` because the elements are discarded with their snapshot.
 */
const supplementedElements = new WeakSet<UIElement>();

/**
 * The ancestors to give the hit-test for an element: its chain in
 * `hierarchy`; empty when the hierarchy is unknown; and `null` (unknown) when
 * the element was added from `ax`, because its parent in the merged hierarchy
 * is a geometric guess and must not prove that a larger hit is its own
 * container.
 *
 * @param hierarchy - The hierarchy the element came from, when known.
 * @param element - The element to tap.
 * @returns The ancestors, or `null` when they must be treated as unknown.
 */
function hitTestAncestors(
  hierarchy: UIElement[] | undefined,
  element: UIElement,
): UIElement[] | null {
  if (!hierarchy) {
    return [];
  }
  return supplementedElements.has(element)
    ? null
    : findAncestors(hierarchy, element);
}

/**
 * Adds to `primary` the elements of `secondary` whose identifier is not in
 * `primary`. Each one is added, without its children, as the last child of
 * the smallest `primary` element whose frame contains its frame, or at the
 * top level when none does. Elements with no identifier are not added. The
 * inputs are not modified.
 *
 * @param primary - The main hierarchy (idb `--api axbridge`).
 * @param secondary - The other hierarchy (idb `--api ax`).
 * @returns `primary` with the missing elements added.
 */
function addMissingIdentifiedElements(
  primary: UIElement[],
  secondary: UIElement[],
): UIElement[] {
  const result = structuredClone(primary);
  const all = flatten(result);
  const known = new Set(all.map((el) => el.identifier).filter(Boolean));
  const missing = flatten(secondary).filter(
    (el) => el.identifier && !known.has(el.identifier),
  );

  for (const el of missing) {
    const { children: _children, ...element } = el;
    const added: UIElement = structuredClone(element);
    supplementedElements.add(added);
    let host: UIElement | undefined;
    for (const candidate of all) {
      if (
        containsFrame(candidate.frame, el.frame) &&
        (!host || area(candidate.frame) < area(host.frame))
      ) {
        host = candidate;
      }
    }
    if (host) {
      host.children = [...(host.children ?? []), added];
    } else {
      result.push(added);
    }
  }
  return result;
}

function flatten(elements: UIElement[]): UIElement[] {
  return elements.flatMap((el) => [el, ...flatten(el.children ?? [])]);
}

type Frame = UIElement['frame'];

function area(frame: Frame): number {
  return frame.width * frame.height;
}

function containsFrame(outer: Frame, inner: Frame): boolean {
  return (
    area(outer) > 0 &&
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/**
 * Normalize idb fields, treating empty child arrays like flat-format leaves.
 *
 * @param node - The idb node.
 * @returns The mapped element.
 */
export function mapIdbElement(node: Record<string, unknown>): UIElement {
  const frame = node.frame as
    | { x: number; y: number; width: number; height: number }
    | undefined;

  return {
    type: (node.type as string) ?? (node.AXType as string) ?? 'Unknown',
    label: (node.AXLabel as string) ?? (node.label as string) ?? undefined,
    value: (node.AXValue as string) ?? (node.value as string) ?? undefined,
    identifier:
      (node.AXUniqueId as string) ?? (node.identifier as string) ?? undefined,
    frame: frame ?? { x: 0, y: 0, width: 0, height: 0 },
    enabled: (node.enabled as boolean) ?? true,
    children:
      Array.isArray(node.children) && node.children.length > 0
        ? node.children.map(mapIdbElement)
        : undefined,
  };
}
