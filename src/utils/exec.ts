import { execFile, ExecFileOptions } from 'node:child_process';

export type ExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

/** Mask substituted for secret text in failure messages. */
export const REDACTED = '•••';

export type ExecSecret = string | readonly string[];

export type ExecOptions = ExecFileOptions & {
  timeoutMs?: number;
  /**
   * Text that must not appear in a failure message, in every form it takes on
   * argv. The raw text alone does not cover the escaped argv element (for
   * example `adb shell input text`), so callers pass both.
   */
  secret?: ExecSecret;
};

function maskSecrets(text: string, secret: ExecSecret | undefined): string {
  const secrets = typeof secret === 'string' ? [secret] : (secret ?? []);
  return secrets
    .filter((value) => value.length > 0)
    .reduce((masked, value) => masked.split(value).join(REDACTED), text);
}

/**
 * Execute a command and return stdout/stderr/exitCode.
 * Rejects only on spawn failure — non-zero exit codes are returned, not thrown.
 *
 * @param command - The command to execute.
 * @param args - Arguments to pass to the command.
 * @param options - Execution options including timeoutMs and secret.
 * @returns The stdout, stderr, and exit code.
 */
export async function exec(
  command: string,
  args: string[],
  options?: ExecOptions,
): Promise<ExecResult> {
  const { timeoutMs = 30_000, secret, ...execOptions } = options ?? {};

  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        ...execOptions,
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024, // 10MB — UI hierarchies can be large
      },
      (error, stdout, stderr) => {
        if (error) {
          const errno = error as NodeJS.ErrnoException;
          if (
            errno.code === 'ENOENT' ||
            errno.code === 'EACCES' ||
            errno.code === 'EPERM'
          ) {
            reject(new Error(maskSecrets(error.message, secret)));
            return;
          }
        }
        resolve({
          stdout: stdout?.toString() ?? '',
          stderr: stderr?.toString() ?? '',
          exitCode: child.exitCode ?? (error ? 1 : 0),
        });
      },
    );
  });
}

export async function execStrict(
  command: string,
  args: string[],
  options?: ExecOptions,
): Promise<string> {
  const result = await exec(command, args, options);
  if (result.exitCode !== 0) {
    // The argv and stderr can carry typed text (`idb ui text <text>`).
    throw new Error(
      maskSecrets(
        `Command failed: ${command} ${args.join(' ')}\n` +
          `Exit code: ${result.exitCode}\n` +
          `stderr: ${result.stderr}`,
        options?.secret,
      ),
    );
  }
  return result.stdout;
}

export async function isCommandAvailable(command: string): Promise<boolean> {
  try {
    const result = await exec('which', [command], { timeoutMs: 5_000 });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}
