package io.metamask.devicemcp.snapshothelper;

import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

/**
 * Runs a tree capture on a worker thread and stops waiting for it at a deadline.
 *
 * <p>The capture reads the tree node by node over binder, and each read waits
 * for the app's UI thread. On a screen that redraws continuously those reads
 * are slow, and a single read can block for seconds, so checking the deadline
 * between reads cannot bound the capture. The host kills {@code am instrument}
 * a few seconds after {@code timeoutMs}; without this bound the helper loses
 * its result record and the host only sees an interrupted run.
 */
final class BoundedCapture {

  /** Thrown when the capture did not finish before the deadline. */
  static final class TimeoutException extends Exception {
    TimeoutException(String message) {
      super(message);
    }
  }

  /** Thrown inside the traversal once the capture has been abandoned. */
  static final class CancelledException extends RuntimeException {
    CancelledException() {
      super("Capture was abandoned at its deadline");
    }
  }

  interface Capture<T> {
    T run() throws Exception;
  }

  private BoundedCapture() {}

  /**
   * Throws {@link CancelledException} when the current capture thread has been
   * interrupted, so an abandoned traversal stops at its next node.
   */
  static void throwIfCancelled() {
    if (Thread.currentThread().isInterrupted()) {
      throw new CancelledException();
    }
  }

  static <T> T run(Capture<T> capture, long timeoutMs) throws Exception {
    if (timeoutMs <= 0) {
      throw new TimeoutException("No time left for the capture");
    }
    FutureTask<T> task = new FutureTask<>(capture::run);
    Thread worker = new Thread(task, "device-mcp-tree-capture");
    worker.setDaemon(true);
    worker.start();

    try {
      return task.get(timeoutMs, TimeUnit.MILLISECONDS);
    } catch (java.util.concurrent.TimeoutException error) {
      task.cancel(true);
      throw new TimeoutException(
          "Capture did not finish within "
              + timeoutMs
              + "ms; the app's UI thread is likely busy redrawing");
    } catch (InterruptedException error) {
      task.cancel(true);
      Thread.currentThread().interrupt();
      throw error;
    } catch (ExecutionException error) {
      Throwable cause = error.getCause();
      if (cause instanceof Exception) {
        throw (Exception) cause;
      }
      if (cause instanceof Error) {
        throw (Error) cause;
      }
      throw new IllegalStateException("Capture failed", cause);
    }
  }
}
