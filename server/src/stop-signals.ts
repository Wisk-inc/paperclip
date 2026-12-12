export type StopSignal = "SIGINT" | "SIGTERM";

type SignalTarget = Pick<NodeJS.Process, "on" | "off">;

/**
 * One clean stop, whatever asks for it and however often. The server stopped
 * on the first SIGINT or SIGTERM with a `once` handler, so the next one took
 * the default action and killed it mid-stop: the automa launcher's own exit
 * sends a second TERM, and runs were left marked running, agents' processes
 * orphaned, App Studio's spend not written and the database pool left open.
 * Later signals now wait for the stop under way; a third Ctrl-C (SIGINT) still
 * ends it at once for a person at a terminal.
 */
export function createStopper(options: {
  run: (signal: StopSignal, exitProcess: boolean, exitCode: number) => Promise<void>;
  forceExit: () => void;
  onRepeat?: (signal: StopSignal, interrupts: number) => void;
  /** The exit code a stop that a signal started ends with (0 when not given). */
  signalExitCode?: (signal: StopSignal) => number;
  target?: SignalTarget;
}) {
  const target = options.target ?? process;
  let stopping: Promise<void> | null = null;
  let interrupts = 0;

  const stop = (signal: StopSignal, exitProcess: boolean, exitCode = 0): Promise<void> => {
    stopping ??= options.run(signal, exitProcess, exitCode).finally(() => {
      // A stop that does not end the process (an embedded server) lets the signals go.
      if (!exitProcess) detach();
    });
    return stopping;
  };

  const onSignal = (signal: StopSignal) => {
    if (signal === "SIGINT") interrupts += 1;
    if (stopping) {
      options.onRepeat?.(signal, interrupts);
      if (signal === "SIGINT" && interrupts >= 3) options.forceExit();
      return;
    }
    void stop(signal, true, options.signalExitCode?.(signal) ?? 0);
  };
  const onInterrupt = () => onSignal("SIGINT");
  const onTerminate = () => onSignal("SIGTERM");
  target.on("SIGINT", onInterrupt);
  target.on("SIGTERM", onTerminate);
  function detach() {
    target.off("SIGINT", onInterrupt);
    target.off("SIGTERM", onTerminate);
  }

  return { stop, isStopping: () => stopping !== null };
}

/**
 * The exit code after a stop by a signal. Under the `automa` launcher it is the
 * signal's usual one (130 for Ctrl-C, 143 for TERM), not 0: the launcher reads
 * 0 as "Automa finished" and stays off, and a server that something outside
 * Automa stopped (kill, pkill node) ended with 0, so Automa stayed down until
 * started by hand. The launcher's own stop (automa stop, Ctrl+C) ends the
 * launcher through its trap, whatever the server's code. Elsewhere (a terminal,
 * systemd, a container) a clean stop still ends with 0.
 */
export function signalExitCodeFor(supervisedByLauncher: boolean): (signal: StopSignal) => number {
  if (!supervisedByLauncher) return () => 0;
  return (signal) => (signal === "SIGINT" ? 130 : 143);
}
