# quoxon extensions: contract v1

Optional npm packages that add a surface to quoxon (a MIDI pad deck, a status bar, a fleet board). Core ships none and knows none by name.
An extension can OPEN an approval or PRESELECT an answer. It can never resolve one, and it never polls Quox: data is pushed to it.

## Loading

Nothing loads unless the package is installed AND listed in `~/.quox/extensions.json`
(`quox ext add|remove|list <pkg>`; `/ext list|on|off <name>` inside quoxon). Install with `npm i -g <pkg>`.
Set env `QUOX_EXT_LIST=<path>` to use another list file (default `~/.quox/extensions.json`), for `quox ext` and quoxon alike (dev and tests).
Resolution order: env `QUOX_EXT_<NAME>_MODULE` (name upper-cased, non-alphanumerics to `_`), a local `import(name)`,
then the global npm root. `/ext list` names where each was found; a miss lists where it looked.

**contractVersion** (integer, this document is `1`). The host refuses an extension whose `contractVersion` is above what it supports,
with a line in `/ext list`: `needs extension contract v2, this quoxon supports v1`. An extension with no `contractVersion` is a
pre-contract (legacy) extension: it loads, and `emit` may use `n` without `id` (see F2). Declare `contractVersion: 1` to get the strict rules.

## Module

Default export (or the module itself):

```ts
interface Extension {
  name: string; version?: string;
  contractVersion?: 1;
  commands?: Command[];
  settings?: SettingDef[];
  create(ctx: { emit(msg: Emit): boolean; log(text: string): void; settings: Record<string, string|number|boolean>; invalidate(): void }): Instance;
}
interface Instance {
  update?(state: State): void;                 // deduped; see Freshness
  close?(): void | Promise<void>;              // see Close
  panel?: Panel;                               // see Panels (one panel per extension)
  onSettings?(next: Record<string, string|number|boolean>): void;
  onEmitResult?(r: { ok: boolean; reason?: string; msg: Emit }): void;
}
```

`panel`, `onSettings` and `onEmitResult` live on the object `create()` returns. There is no module-level `onSettings`.

## Commands

```ts
interface Command {
  name: `/${string}`; help?: string;
  subcommands?: { name: string; help?: string }[];   // feed /help and Tab completion
  run(args: string[], ctx: { raw: string; say(text: string, tone?: 'ok'|'warn'|'accent'|'dim'): void; extension: string; loaded: string[] }): string | { text: string; tone?: string } | Promise<...>;
}
```

`args` is the text after the command split on whitespace; `ctx.raw` is the same text unsplit. Commands exist only while the extension is loaded.
A thrown error is printed as `<cmd>: <message>`, never crashes the window.

## State

`update(state)` is deduped (a push identical except `at` is dropped) and sent at most once per second.

```ts
interface State {
  at: string;                 // ISO time of this push
  stale?: true;               // present only when the host's last successful server read is over 60 s old
  org: { id: string|null; name: string|null };
  approvals: { count: number; items: { n: number; id: string|null; risk: 'low'|'high'; title: string; agent: string|null; options?: { key: string; label: string }[] }[] };
  health: Record<string, 'ok'|'warn'|'down'>;
  loops: { id: string; title: string; turn: number; max: number; status: string }[];
  fleet: { total: number; online: number; offline: number; warn: number; hosts: { name: string; state: 'ok'|'warn'|'down' }[] };  // hosts max 16, may be empty
  evidence: { chain: 'ok'|'broken'|'unknown'; checked_at: string|null };   // PLACEHOLDER: always 'unknown' until quoxon holds a chain status
  sessions: { active: number };
  event?: { seq: number; id?: string; kind: string; text: string; level: 'info'|'ok'|'warn'|'error' };
}
```

**Freshness.** `state.at` is set on every push. While any extension is loaded the host pushes a heartbeat every 15 s, even when nothing
changed, so `at` keeps moving. `stale: true` means the data may be old (the server was not read for over 60 s): show it as such.

**Event ids.** `event.seq` is a positive integer, monotonic within one quoxon window session and never reused; a new event gets the next number,
the seq changes only when `kind`, `text`, `level` or `id` changes: a repeat of the held event keeps its seq until `alert_ack`. `event.id` appears only when the server supplied one.

`fleet` comes from a 30 s poll of the host list while an extension is loaded.

## emit

```ts
type Emit =
  | { type: 'open_approval'; id: string; n?: number }
  | { type: 'pick'; id: string; n?: number; option: string }
  | { type: 'alert_ack' };
```

`id` (from `approvals.items[].id`) is REQUIRED for `open_approval` and `pick`. `n` is display-only; when `id` and `n` disagree, `id` wins
(logged). An unknown, missing or already-resolved `id` is refused through `onEmitResult({ ok:false, reason, msg })`, and is never retargeted
to another item. `pick` only fills the composer with the answer command: the user presses Enter, high risk still needs the step-up PIN.
`alert_ack` clears the event. emit returns `true` when accepted and is ignored once the extension is unloaded.
(Legacy extensions without `contractVersion` may omit `id` and use `n`.)

## Panels and tabs

```ts
interface Panel {
  title: string;
  render(a: { width: number; height: number; focused: boolean; theme: Theme }): string[];   // pure
  onKey?(key: string): boolean;     // true = consumed, see Keys
  onFocus?(): void; onBlur?(): void;
}
```

```ts
interface Theme { name: 'dark'|'light'|'mono'; color: boolean; unicode: boolean }
```

The host owns the tab strip, shown only when one or more panels exist. The panel region sits above the composer, height
`min(12, 40% of terminal rows)`, collapsed until a panel is focused or opened. `/ext tab <name>` focuses (and opens) a panel; `/ext tab off`
collapses; Ctrl+] cycles focus through the panels; Esc returns keys to the composer (the panel stays open). While focused, keys go to
`onKey` first; a key it does not consume is dropped. The panel never receives `escape` or `ctrl+]`: the host consumes both.

**Keys.** `onKey(key)` gets one of `up down left right enter tab backspace space home end pageup pagedown`, otherwise the single typed
character (`a`, `?`, `/`), or `ctrl+<c>` / `alt+<c>` for the modifier combinations the terminal reports. Pasted text arrives one
character at a time.

`render` must be pure and fast. The 50 ms budget is wall-clock per render call (`performance.now`). The host clips the result to `height` lines and `width` columns. A render that throws, or takes over 50 ms,
shows `panel error` in its place and is retried no sooner than 5 s later; it never crashes the window. The panel re-renders on every state
push and on `invalidate()` (passed to `create`, throttled to 4 per second).

## Settings

```ts
interface SettingDef { key: string; type: 'string'|'number'|'bool'|'enum'; default: string|number|boolean; help: string; choices?: string[] }
```

Values live in `~/.quox/extensions.json` on the extension's entry as `settings: { <key>: value }`. `create({ settings })` receives the resolved
object (defaults overlaid with stored values). `/ext set <name> <key> <value>` validates by type (number: `Number()` and it must be a finite number; bool: `true|yes|on|1` or
`false|no|off|0`, case-insensitive, anything else is rejected with a message; enum: an exact match to one of `choices`; string: any text), stores it, and calls `onSettings(next)` on the running instance.
`/ext settings <name>` lists each key with its value, default and help. The extension must be loaded and listed.

## Close

`close()` may return a promise. The host awaits it for at most 500 ms, then drops the instance anyway and logs it. It must be idempotent
(the host may call it twice) and must free every timer, interval, watcher, device and process listener, because hot reload calls it on each change.

## Hot reload

While an extension is loaded, quoxon watches its `package.json` (`fs.watch`, 2 s debounce, plus a 30 s stat poll because global installs
replace directories). When the version or mtime changes it awaits `close()` on the old instance (500 ms cap), drops its commands and panel,
re-imports the entry with a cache-busting `?v=<version>-<mtime>`, and calls `create()` again, then prints `↻ <name> updated <old> -> <new>`.
Only the entry module is re-imported. A failed reload leaves the old instance closed, prints the error once, and shows `failed: <error>` in
`/ext list` until the next change. Watchers and timers are cleared on `/ext off`, unload and exit.
