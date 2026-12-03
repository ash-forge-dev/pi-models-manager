# pi-models-manager

Manage the models of your own pi endpoints from one screen, instead of editing
JSON across several files.

```
pi → /mm
┌ Models · local-endpoint ──────────────────── 3/3 in cycle · auth ok ┐
│   model                             ctx     out  RVAD              │
│ ▸ ● vendor::chat                    1.0M   100k  RVA·              │
│   ● * vendor::reasoner              262k    50k  R·A·              │
│   ○   vendor/big-model              262k    50k  R·A·              │
├─────────────────────────────────────────────────────────────────────┤
│ vendor::chat                                        overrides: none│
│  context     1048576                                                │
│  maxTokens   100000                                                 │
└─────────────────────────────────────────────────────────────────────┘
```

`●` in cycle · `○` not · `*` overridden · `R` reasoning · `V` vision · `A` usable
· `D` default

## Install

```bash
git clone https://github.com/ash-forge-dev/pi-models-manager.git \
  ~/.pi/agent/extensions/pi-models-manager
```

Then `/reload` in pi. No dependencies, no build step. `.pi/extensions/` instead for
one project.

## Use

`/mm` opens the screen. Add an endpoint with `n` (id + baseUrl) and its models are
discovered automatically.

| Key | |
| --- | --- |
| `↑` `↓` | move |
| `tab` / `enter` | list ↔ fields |
| `enter` | edit value |
| `space` | cycle scope (list) / toggle value (field) |
| `shift ↑↓` | reorder in the cycle |
| `[` `]` | switch endpoint |
| `e` | endpoint settings |
| `n` | new endpoint |
| `v` | run checks |
| `r` | re-discover the endpoint's models, re-reading both config files |
| `a` | rescan a hand-written models list into discovery |
| `x` | clear overrides |
| `/` | filter |
| `D` `D` | delete endpoint (in endpoint screen) |
| `esc` / `q` | back / close |

## What it writes

- `~/.pi/agent/models.json` → `providers.<id>`. Per-model values go in
  `modelOverrides`, which pi applies last, so they survive rediscovery.
- `~/.pi/agent/settings.json` → `enabledModels`, the Ctrl+P cycle and its order.

### Rescan a static list

If an endpoint already has a hand-written `models` array, `/mm` leaves it alone.
Press `a` on that endpoint to rescan it: each entry's metadata moves into
`modelOverrides`, the block is marked discovery-managed, and the list is refetched.
Existing override keys win, so hand-tuned values survive; new models from the
endpoint show up from then on.

Two things happen without asking:

- **Discovered models are cached into models.json.** A provider block with only
  connection settings gives pi zero models — the list normally exists only while
  this extension runs. So after a successful discovery the list is also written to
  the block's `models` array, marked `"modelsManagedBy": "models-manager"`. Launches
  then keep their models when the extension is disabled, removed, or the endpoint is
  down. A `models` list you wrote by hand (no marker) is never touched; delete the
  marker to take a cached list back.
- **Privacy flags are seeded once.** On the first session, absent keys only:
  `"enableInstallTelemetry": false` and `"enableAnalytics": false` in
  settings.json. Values you set on purpose are never flipped.

The default model is left to `/model`; `/mm` only displays it.

For custom endpoints nothing else registers, `/mm` fetches `GET <baseUrl>/models`
and maps what the server reports. Missing limits fall back to 32768 context /
16384 output; fix them with `all ctx` / `all maxTokens` in the endpoint screen.

## When models.json does not parse

pi cannot read a models.json with a syntax error, so it launches with none of those
providers — the model picker is empty and `[` `]` has nothing to switch to. `/mm`
cannot fix it either: every write is refused until the file parses again. The screen
shows the parse error and the offending line; fix the file by hand (`~/.pi/agent/
models.json`), then press `r` to reload without leaving the screen.

## Safety

- Read-modify-write: unknown keys and file permissions are preserved.
- A file that fails to parse is never overwritten.
- Built-in providers are never touched.
- A hand-written `models` list is never replaced; only caches marked
  `modelsManagedBy` are.

## Tests

```bash
npm test
```

Four headless suites. No credentials or terminal needed; each runs against a
throwaway agent dir.
