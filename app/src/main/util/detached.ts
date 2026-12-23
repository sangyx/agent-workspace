// A remote CLI that outlives its SSH connection. The laptop sleeps, the Wi-Fi changes: the CLI on the
// host keeps working, and the app picks its output up where it left off once it can connect again.
//
// On the host, in its own folder under ~/.cache/agent-workspace/run/<id>:
//   in     a named pipe, the CLI's stdin; a keeper holds it open, so no connection closing it reads as EOF
//   out    the CLI's stdout, a plain file: what was written while nobody was connected waits there
//   err    its stderr; pid, keeper, exit (its exit code, once it ends); alive (touched while connected)
// An attachment (one long-lived ssh) forwards our input into the pipe and reads `out` from the byte
// after the last one received; it ends with the CLI's exit code, or 75 when the connection goes.
//
// To the caller (the Claude Agent SDK, Codex's app-server client) it is one process: one stdin,
// one stdout, one 'exit' when the CLI itself ends (or is killed), whatever happened to connections.

import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { LeftBridges } from '../../shared/types';
import { shq } from './ssh';

/** How commands reach the host: ssh in the app, a local shell in tests. */
export interface RemoteRunner {
  /** A long-lived command whose stdio is the connection. */
  spawn(command: string): ChildProcessWithoutNullStreams;
  /** A short command. */
  run(command: string, timeoutMs?: number): Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface DetachedOptions {
  /** Waits between attempts to connect again (ms); the last one repeats. */
  backoff?: number[];
  /** Gives up (exit 255) after trying to connect again for this long (73 h by default, just over the lease). */
  giveUpMs?: number;
  /** Minutes without a connection after which the host stops the CLI itself (three days by default: the app may be
   *  closed over a weekend while the CLI works; a run it looks after again is touched, so it is not stopped). */
  leaseMin?: number;
  /** Told when the connection goes and comes back (for a status line). */
  onLink?: (state: 'lost' | 'back') => void;
  /**
   * A run left on the host earlier, taken up again instead of starting one: the CLI there is not restarted;
   * its output is read from `offset` on and input reaches it as before.
   */
  adopt?: { runId: string; offset: number };
}

/** How an attachment says the CLI ended, and with what code (last line of its stderr). */
const MARK = 'AMW_EXIT';
/** How an attachment says how much input the host has taken in so far (first line of its stderr). */
const HAVE = 'AMW_HAVE';
/** The attachment's exit code when its connection ended (not the CLI). */
const LOST = 75;
/** ...and when the run's folder is gone (cleaned up, or the host was reset). */
const GONE = 74;

const BASE = '"$HOME/.cache/agent-workspace/run"';

/** Stops sent to hosts and not answered yet: the app waits for them before it quits. */
const stopping = new Set<Promise<unknown>>();

/** A detached run on a host, as the app left it (its run folder, and how much of its output was read). */
export interface RunHandle {
  runId: string;
  /** Bytes of its output received so far. */
  offset: number;
  /** Its last lines of output, and the ids of the requests answered from here (to find what it still waits on). */
  recent: string[];
  answered: string[];
  /** The tool bridges its session had (filled in by the session that leaves it). */
  bridges?: LeftBridges;
}

/** The runs this app started, by the process object handed to the caller. */
const runs = new WeakMap<object, { info: () => RunHandle; leave: () => void }>();

/**
 * Lets go of a detached run without stopping it (the app quits while its CLI is working): the connection
 * closes, the CLI keeps going on the host, and nothing the caller does afterwards (closing, killing) reaches it.
 * Undefined for a process that is not a detached run.
 */
export function leaveRun(proc: unknown): RunHandle | undefined {
  const r = proc && typeof proc === 'object' ? runs.get(proc) : undefined;
  if (!r) return undefined;
  const info = r.info();
  r.leave();
  return info;
}

/** What the research runtime on the host answered in a run while the app was away (keys, as in away-run.ts). */
export async function runAnswered(runner: RemoteRunner, runId: string): Promise<Set<string>> {
  if (!/^[0-9a-f-]{36}$/.test(runId)) return new Set();
  const r = await runner.run(`cat ${BASE}/${runId}/answered 2>/dev/null; true`, 20_000);
  return new Set(r.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
}

/** A detached run's handle while it is connected (its id, for the research runtime to look after it). */
export function runOf(proc: unknown): RunHandle | undefined {
  return proc && typeof proc === 'object' ? runs.get(proc)?.info() : undefined;
}

/** Waits (up to `ms`) for the stops sent to hosts, so quitting does not leave CLIs running there. */
export async function settleStops(ms = 5000): Promise<void> {
  if (!stopping.size) return;
  await Promise.race([Promise.allSettled([...stopping]), new Promise((r) => setTimeout(r, ms))]);
}

function track<T>(p: Promise<T>): Promise<T> {
  stopping.add(p);
  void p.finally(() => stopping.delete(p)).catch(() => {});
  return p;
}

function startScript(id: string, command: string, leaseMin: number): string {
  // The run itself, written to a file (quoted heredoc: taken literally) and started with nohup.
  const run = [
    'D="$1"',
    'echo $$ > "$D/runner"',
    // The keeper: holds the pipe open for writing; and the lease: nobody connected or looked after it for leaseMin
    // minutes, the CLI stops. `alive` tracks desktop app proximity (`appNear`), while `lease` is also renewed by the
    // host research runtime so long multi-day unattended studies are never killed prematurely.
    `( exec 3>"$D/in"; while :; do sleep 60 3>&-; if [ -n "$(find "$D/alive" -mmin +${leaseMin} 2>/dev/null)" ] && { [ ! -e "$D/lease" ] || [ -n "$(find "$D/lease" -mmin +${leaseMin} 2>/dev/null)" ]; }; then kill "$(cat "$D/pid" 2>/dev/null)" 2>/dev/null; break; fi; done ) &`,
    'echo $! > "$D/keeper"',
    // The CLI reads through cat, not from the pipe file itself: Claude Code on macOS can miss a long first line that
    // reaches a FIFO in pieces (as input over ssh does), and then waits forever. Waited for on its own (cat lasts
    // until the keeper goes), its exit code kept, then the keeper let go.
    'cat "$D/in" | {',
    // This shell (the one that records the exit code) is the run's runner.
    `  sh -c 'echo $PPID' > "$D/runner"`,
    '  exec 3<&0',
    `  ( ${command} ) <&3 > "$D/out" 2> "$D/err" &`,
    '  echo $! > "$D/pid"',
    '  wait $!',
    '  echo $? > "$D/exit.tmp" && mv "$D/exit.tmp" "$D/exit"',
    '  kill "$(cat "$D/keeper")" 2>/dev/null',
    '}',
  ].join('\n');
  const eof = `AMW_RUN_${randomBytes(8).toString('hex')}`;
  return [
    `B=${BASE}; D="$B/${id}"`,
    // Runs nobody came back for (the app gone for good): cleared once neither `alive` nor `lease` was touched for four
    // days, never by the folder's age: a run may go on for days or weeks while looked after by the host runtime.
    // Only clear dirs without `alive` if older than 10 min so concurrent starts never race.
    'mkdir -p "$B" && for r in "$B"/*/; do [ -d "$r" ] || continue; if { [ ! -e "$r/alive" ] && [ -n "$(find "$r" -maxdepth 0 -mmin +10 2>/dev/null)" ]; } || { [ -n "$(find "$r/alive" -mmin +5760 2>/dev/null)" ] && { [ ! -e "$r/lease" ] || [ -n "$(find "$r/lease" -mmin +5760 2>/dev/null)" ]; }; }; then kill "$(cat "$r/pid" 2>/dev/null)" "$(cat "$r/keeper" 2>/dev/null)" 2>/dev/null; rm -rf "$r"; fi; done 2>/dev/null',
    'mkdir "$D" && mkfifo "$D/in" && : > "$D/out" && : > "$D/inlog" && touch "$D/alive" "$D/lease" || exit 70',
    `cat > "$D/run.sh" <<'${eof}'\n${run}\n${eof}`,
    'nohup sh "$D/run.sh" "$D" </dev/null >/dev/null 2>&1 &',
    'echo started',
  ].join('\n');
}

/**
 * `inFrom`: where in the run's input (bytes the host has taken in all, kept count of in `inlog`) the input we send
 * again starts; -1 when we know nothing of it yet (a run taken up). What the host already has is skipped, so input
 * that was on its way when a connection went is sent again without reaching the CLI twice.
 */
function attachScript(id: string, offset: number, input: boolean, inFrom = -1): string {
  return [
    `D=${BASE}/${id}`,
    `cd "$D" 2>/dev/null || exit ${GONE}`,
    // Our stdin kept for cat; the shell's own notices (jobs killed) kept out of what the caller reads.
    'exec 3<&0 4>&2 2>/dev/null',
    // One connection at a time: one that went without the host noticing (a laptop asleep) lets go of the pipe.
    '[ -f conn ] && kill $(cat conn) 2>/dev/null',
    'touch alive lease',
    `tail -c +${offset + 1} -f out & t=$!`,
    // With input: forwarded into the pipe. Without (the caller ended it): only the rest of the output.
    ...(input
      ? [
          'have=$(wc -c < inlog 2>/dev/null); have=$((${have:-0} + 0))',
          `printf '${HAVE} %s\\n' "$have" >&4`,
          `skip=$((have - (${inFrom}))); [ ${inFrom} -lt 0 ] && skip=0; [ "$skip" -lt 0 ] && skip=0`,
          '{ [ "$skip" -gt 0 ] && dd bs=1 count="$skip" of=/dev/null 2>/dev/null; cat; } <&3 | tee -a inlog > in & c=$!; echo "$t $c" > conn',
        ]
      : ['c=$t; echo "$t" > conn']),
    // Until the CLI ends, or our side goes (its stdin closes: cat ends; or tail cannot write), or the CLI is
    // gone without a word (killed outright, the host restarted): nothing will write its exit code then.
    'alive() { [ ! -f pid ] || kill -0 "$(cat pid)" 2>/dev/null; }',
    'while [ ! -f exit ] && kill -0 $c 2>/dev/null && alive; do sleep 1; touch alive lease; done',
    `if [ ! -f exit ] && ! alive; then sleep 1; [ -f exit ] || { kill $t $c 2>/dev/null; cd /; rm -rf "$D"; exit ${GONE}; }; fi`,
    // The CLI ended: its last words and its exit code (whatever it is: 255 or 75 too), as a marker. The
    // rest of its output is fetched by byte count after this, and the folder removed then.
    'if [ -f exit ]; then',
    '  kill $t $c 2>/dev/null',
    `  tail -c 2048 err >&4; printf '\\n${MARK} %s\\n' "$(cat exit)" >&4; exit 0`,
    'fi',
    `kill $t 2>/dev/null; exit ${LOST}`,
  ].join('\n');
}

/**
 * Starts `command` (a shell command line, run in the host's login shell) detached from the connection,
 * and returns it as one process. `exit` codes: the CLI's own; 255 when it could not be started or
 * reached again; null with a signal when killed from here.
 */
export function detachedSpawn(runner: RemoteRunner, command: string, opts: DetachedOptions = {}): ChildProcessWithoutNullStreams {
  const backoff = opts.backoff ?? [1000, 2000, 5000, 10_000, 30_000];
  // Longer than the host's lease (three days): a run given up on here has stopped there before another takes its place.
  const giveUpMs = opts.giveUpMs ?? 73 * 3600_000;
  const adopt = opts.adopt && /^[0-9a-f-]{36}$/.test(opts.adopt.runId) ? opts.adopt : undefined;
  const id = adopt?.runId ?? randomUUID();
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid?: number;
    killed: boolean;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: (signal?: NodeJS.Signals) => boolean;
  };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(proc, { stdin, stdout, stderr, killed: false, exitCode: null, signalCode: null });

  let received = adopt?.offset ?? 0;
  /** Sees each piece of output passed on (set below). */
  let noteOut: (d: Buffer | string) => void = () => {};
  let attachment: ChildProcessWithoutNullStreams | null = null;
  /**
   * Input not yet known to have reached the host: sent again with each new connection (one that goes may lose
   * what was on its way), and let go of once the host's count says it has it. `inBase`: the host's count where our
   * input starts (unknown for a run taken up, until its first connection says).
   */
  let inFlight: Buffer[] = [];
  let confirmed = 0;
  let inBase: number | null = adopt ? null : 0;
  const settleInput = (have: number) => {
    if (inBase === null) inBase = have - confirmed;
    let drop = have - inBase - confirmed;
    while (drop > 0 && inFlight.length) {
      const b = inFlight[0];
      if (b.length <= drop) {
        inFlight.shift();
        drop -= b.length;
        confirmed += b.length;
      } else {
        inFlight[0] = b.subarray(drop);
        confirmed += drop;
        drop = 0;
      }
    }
  };
  // Once written, the host's count is asked for (shortly after, once for a burst), so `inFlight` stays small.
  let checkTimer: NodeJS.Timeout | null = null;
  const checkSoon = () => {
    if (checkTimer || ended) return;
    checkTimer = setTimeout(() => {
      checkTimer = null;
      if (ended || !inFlight.length || inBase === null) return;
      void runner
        .run(`wc -c < ${BASE}/${id}/inlog 2>/dev/null`, 15_000)
        .then((r) => {
          const have = Number(r.stdout.trim());
          if (r.code === 0 && Number.isFinite(have)) settleInput(have);
          if (inFlight.length) checkSoon();
        })
        .catch(() => checkSoon());
    }, 2000);
    checkTimer.unref?.();
  };
  let ended = false;
  let lostSince = 0;
  /** The caller ended our stdin: the connection that carried it is closed, and the next one only reads. */
  let inputEnded = false;
  let reattachNow = false;
  let tries = 0;
  let retry: NodeJS.Timeout | null = null;

  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (ended) return;
    ended = true;
    if (retry) clearTimeout(retry);
    if (checkTimer) clearTimeout(checkTimer);
    proc.exitCode = code;
    proc.signalCode = signal;
    stdout.end();
    stderr.end();
    // After the streams' last data, like a child process.
    setImmediate(() => {
      proc.emit('exit', code, signal);
      proc.emit('close', code, signal);
    });
  };

  const attach = () => {
    if (ended) return;
    const a = runner.spawn(attachScript(id, received, !inputEnded, inBase === null ? -1 : inBase + confirmed));
    attachment = a;
    a.stdout.on('data', (d: Buffer) => {
      if (ended) return;
      received += d.length;
      noteOut(d);
      stdout.write(d);
    });
    // Kept, not streamed: ssh's notices about a connection we will open again, or the CLI's last words.
    let errText = '';
    let told = false;
    a.stderr.on('data', (d: Buffer) => {
      errText = (errText + d.toString()).slice(-8000);
      if (told) return;
      const m = new RegExp(`(?:^|\\n)${HAVE} (\\d+)\\n`).exec(errText);
      if (!m) return;
      told = true;
      errText = errText.slice(0, m.index) + errText.slice(m.index + m[0].length);
      settleInput(Number(m[1]));
      if (inFlight.length) checkSoon();
    });
    a.stdin.on('error', () => {});
    // Everything not known to have arrived: the host skips what it already has.
    if (!inputEnded) for (const b of inFlight) a.stdin.write(b);
    // Back once an attachment holds (a failed connection ends within moments).
    const holds = setTimeout(() => {
      if (attachment !== a || !lostSince) return;
      lostSince = 0;
      tries = 0;
      opts.onLink?.('back');
    }, 2000);
    a.on('error', () => {});
    a.on('close', (code) => {
      clearTimeout(holds);
      if (attachment === a) attachment = null;
      if (ended) return;
      if (proc.killed) return finish(null, 'SIGTERM');
      const marked = new RegExp(`\\n?${MARK} (\\d+)\\s*$`).exec(errText);
      if (marked) {
        stderr.write(errText.slice(0, marked.index));
        const cli = Number(marked[1]);
        // The rest of its output (from the byte after the last received), then its folder goes.
        void runner
          .run(`cd ${BASE}/${id} 2>/dev/null && tail -c +${received + 1} out && cd / && rm -rf ${BASE}/${id}`, 60_000)
          .then((r) => {
            if (r.stdout) {
              noteOut(r.stdout);
              stdout.write(r.stdout);
            }
          })
          .catch(() => {})
          .finally(() => finish(cli, null));
        return;
      }
      if (code === GONE) {
        stderr.write(errText);
        return finish(255, null);
      }
      if (reattachNow && (code === LOST || code === 255 || code === null)) {
        reattachNow = false;
        return attach();
      }
      if (code === LOST || code === 255 || code === null) {
        if (!lostSince) {
          lostSince = Date.now();
          opts.onLink?.('lost');
        }
        if (Date.now() - lostSince > giveUpMs) return finish(255, null);
        retry = setTimeout(attach, backoff[Math.min(tries++, backoff.length - 1)]);
        return;
      }
      finish(code, null);
    });
  };

  stdin.on('data', (d: Buffer) => {
    if (left) return;
    noteAnswer(d);
    inFlight.push(d);
    if (attachment && attachment.stdin.writable) attachment.stdin.write(d);
    checkSoon();
  });
  // The caller is done with it (end of input): the keeper lets go, the CLI reads EOF and ends on its own.
  // Every writer has to let go of the pipe for the CLI to see EOF: the keeper, and the connection's cat.
  stdin.on('end', () => {
    if (left) return;
    inputEnded = true;
    reattachNow = !!attachment;
    void track(runner.run(`cd ${BASE}/${id} 2>/dev/null && kill $(cat keeper) $(cat conn 2>/dev/null) 2>/dev/null; true`, 15_000)).catch(() => {});
  });

  /** Left running on the host: what the caller does from now on stays here. */
  let left = false;
  // Its recent lines, and the requests answered from here (a request open when the app quits is asked again).
  const recent: string[] = [];
  const answered = new Set<string>();
  let outPart = '';
  let inPart = '';
  // Read from what is passed on (not a listener of our own, which would start the stream before the caller reads).
  noteOut = (d: Buffer | string) => {
    const lines = (outPart + d.toString()).split('\n');
    outPart = lines.pop() ?? '';
    for (const l of lines) if (l.trim()) recent.push(l);
    if (recent.length > 300) recent.splice(0, recent.length - 300);
  };
  const noteAnswer = (d: Buffer) => {
    const lines = (inPart + d.toString()).split('\n');
    inPart = lines.pop() ?? '';
    for (const l of lines) {
      try {
        const m = JSON.parse(l) as Record<string, unknown>;
        const r = (m.response ?? {}) as Record<string, unknown>;
        if (m.type === 'control_response' && typeof r.request_id === 'string') answered.add(r.request_id);
        else if ((typeof m.id === 'string' || typeof m.id === 'number') && !m.method && ('result' in m || 'error' in m)) answered.add(String(m.id));
      } catch {
        // Not a protocol line.
      }
    }
  };
  runs.set(proc, {
    info: () => ({ runId: id, offset: received, recent: [...recent], answered: [...answered] }),
    leave: () => {
      left = true;
      ended = true;
      if (retry) clearTimeout(retry);
      if (checkTimer) clearTimeout(checkTimer);
      inFlight = [];
      attachment?.kill('SIGTERM');
    },
  });

  proc.kill = (signal: NodeJS.Signals = 'SIGTERM') => {
    if (left) return false;
    if (ended || proc.killed) return false;
    proc.killed = true;
    const sig = signal.replace(/^SIG/, '');
    // Best effort: offline, the lease stops it on the host later.
    // ...and its folder goes once it has (nobody will read the rest of its output).
    void track(runner.run(`kill -${sig} "$(cat ${BASE}/${id}/pid)" 2>/dev/null; kill "$(cat ${BASE}/${id}/keeper)" 2>/dev/null; (sleep 3; rm -rf ${BASE}/${id}) </dev/null >/dev/null 2>&1 & true`, 15_000)).catch(() => {});
    if (attachment) attachment.kill('SIGTERM');
    finish(null, signal);
    return true;
  };

  // Taken up again: nothing to start (a run that is gone ends the first connection, like a CLI that could not start).
  if (adopt) setImmediate(attach);
  else void runner
    .run(startScript(id, command, opts.leaseMin ?? 3 * 24 * 60), 60_000)
    .then((r) => {
      if (ended) return;
      if (r.code !== 0 || !r.stdout.includes('started')) {
        stderr.write(r.stderr);
        return finish(r.code === 0 ? 255 : r.code, null);
      }
      attach();
    })
    .catch((e: Error) => {
      stderr.write(e.message);
      finish(255, null);
    });

  return proc as unknown as ChildProcessWithoutNullStreams;
}

// ---------------------------------------------------------------- runs left on a host (the app quit meanwhile)

/** What a left run has done since it was left: its output from `offset` (at most `max` bytes), and whether it ended. */
export interface RunState {
  /** The run's folder is gone (cleaned up, or the host was reset). */
  gone: boolean;
  /** Its exit code once it ended; null while it runs. */
  exit: number | null;
  /** New output, from the byte after `offset`. */
  output: string;
  /** Bytes of output now read in all. */
  offset: number;
}

/** Reads what a left run wrote since `offset`, and keeps it from being stopped by the lease (it is looked after). */
export async function peekRun(runner: RemoteRunner, runId: string, offset: number, max = 2_000_000): Promise<RunState> {
  if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error('Not a run id.');
  const r = await runner.run(
    [`D=${BASE}/${runId}`, 'cd "$D" 2>/dev/null || { echo GONE; exit 0; }', 'touch alive lease', 'if [ -f exit ]; then echo "EXIT $(cat exit)"; elif [ -f pid ] && ! kill -0 "$(cat pid)" 2>/dev/null; then echo "EXIT 255"; else echo RUNNING; fi', `tail -c +${offset + 1} out | head -c ${max}`].join('\n'),
    30_000,
  );
  if (r.code !== 0) throw new Error(r.stderr.trim() || `Could not read the run (exit ${r.code}).`);
  const nl = r.stdout.indexOf('\n');
  const head = nl === -1 ? r.stdout : r.stdout.slice(0, nl);
  const output = nl === -1 ? '' : r.stdout.slice(nl + 1);
  if (head === 'GONE') return { gone: true, exit: null, output: '', offset };
  const m = /^EXIT (\d+)/.exec(head);
  return { gone: false, exit: m ? Number(m[1]) : null, output, offset: offset + Buffer.byteLength(output) };
}

/** Writes one line into a left run's input (an answer to a request it is waiting on). */
export async function writeRun(runner: RemoteRunner, runId: string, line: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error('Not a run id.');
  const r = await runner.run(`D=${BASE}/${runId}; [ -p "$D/in" ] || exit 3; printf '%s\\n' ${shq(line)} > "$D/in"`, 30_000);
  if (r.code !== 0) throw new Error(r.code === 3 ? 'The run has ended.' : r.stderr.trim() || 'Could not answer the run.');
}

/** Stops a left run and removes its folder. */
export async function stopRun(runner: RemoteRunner, runId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(runId)) return;
  await runner.run(`D=${BASE}/${runId}; kill "$(cat "$D/pid" 2>/dev/null)" 2>/dev/null; kill "$(cat "$D/keeper" 2>/dev/null)" 2>/dev/null; sleep 1; rm -rf "$D"; true`, 30_000).catch(() => undefined);
}
