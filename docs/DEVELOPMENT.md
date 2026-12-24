# Development, validation, and releases

## Toolchain and repository layout

Portable, token-efficient validation is a project priority. `scripts/qa.py` is the standard-library-only control plane and the default entrypoint on Windows, Linux, CI, and the Steam Machine. A Python-only checkout can perform repository and backend-focused work; Node is a lazy frontend/build dependency, not a universal development prerequisite.

- Python 3.11 or newer
- Node.js 18 or newer
- pnpm 9.15.9, pinned by `package.json`

The Python backend has no runtime package-install step on SteamOS. Pure-Python runtime dependencies are pinned with hashes in `requirements-runtime.lock` and committed as `py_modules/vendor`, because the official Decky Store builder copies `py_modules/` as the repository holds it and installs nothing; both packagers ship that tree. **The committed runtime dependency tree** below is how it is rebuilt and what checks it. `requirements-dev.txt` repeats those exact pins for local tests and adds test tooling. Frontend packages are build dependencies and are not shipped as `node_modules`.

The root is intentionally the repository control plane, not a document folder. Keep these files at the root:

- `main.py`, `plugin.json`, `package.json`, `src/`, `dist/`, and `py_modules/` follow Decky Loader and its build conventions;
- `py_modules/stdlib_fallback/` contains verbatim CPython 3.11.7 `xml`, `html`,
  and `_markupbase` compatibility assets for Decky's stripped PyInstaller
  runtime; keep their pinned source, license, package smoke, and
  import-on-missing behavior synchronized;
- `py_modules/stdlib_fallback/python314/pathlib_types.py` is verbatim CPython
  3.14.8 `Lib/pathlib/types.py`. `ce_decky/runtime_compat.py` loads only this
  missing submodule on Python 3.14 before anyio/httpcore import; a native module
  and parent package stay authoritative. Its full license ships from defaults;
- `rollup.config.js`, `tsconfig*.json`, `pytest.ini`, and `requirements-dev.txt` use normal tool discovery and short commands;
- `.editorconfig`, `.gitattributes`, and `.gitignore` must cover the entire tree and keep Windows-to-SteamOS text handling predictable;
- `README.md`, `AGENTS.md`, `CHANGELOG.md`, and `LICENSE` must be easy to discover and are also release/legal entry points;
- `defaults/THIRD_PARTY_NOTICES.md` and `defaults/licenses/` are the same kind of entry point and sit there for one reason: the Decky CLI packages a fixed set of top-level files and strips the `defaults/` prefix from everything under it, so this is the only path by which a notice reaches the Store artifact. Both packagers put them at the root of the archive.

Moving these into a generic `config/` or `docs/` directory would require non-standard flags, complicate upstream Decky reuse, and save no agent context. Generated files belong under ignored `build/` or `artifacts/`.

## Dependency restore

Let the selected validation profile restore only what it needs:

```powershell
python scripts/qa.py --bootstrap
```

Exact pinned packages already present in the active Python are reused; otherwise the Python environment is cached in `.venv` by the SHA-256 of `requirements-dev.txt`. When frontend work is selected, bootstrap invokes exact `pnpm@9.15.9` through Corepack and records the `package.json`/lock fingerprint in `node_modules`; unchanged environments are not restored again. The ordinary runner calls `node`, TypeScript, Vitest, and Rollup directly and never asks whatever globally installed `pnpm` happens to be active to inspect or mutate the checkout.

Use read-only discovery when diagnosing a fresh machine:

```powershell
python scripts/qa.py --check-env
```

`python_dev` is what a `--pytest` selection needs and `full_suite` what the whole backend suite needs beside it, the workers it runs on. An environment restored before those were added runs every selection as it is and reports only the whole suite as owed a `--bootstrap`, natively and in WSL alike. Where the Python that runs `qa.py` has every pin itself, it is used in place of such an environment, and there is nothing to restore.

Do not update `pnpm-lock.yaml` incidentally. A dependency change must update the manifest and lockfile together, explain why the pin changed, and run the full gate.

### Local frontend fallback

The resident Cheat Engine bridge is Lua, so it is validated by running the exact shipped script under a stock interpreter against a Cheat Engine API stub: the production Python renderers produce the descriptor and control files, the real bridge consumes them, and the production Python parser validates the status it writes. Any `lua`, `lua5.4`, `lua5.3` or `luajit` on `PATH` is discovered lazily and reported by `--check-env`; without one the stage skips locally and remains authoritative in CI, which installs `lua5.4`. Never install an interpreter on a SteamOS target to make it run.

When frontend source must be changed from an environment that cannot restore the pinned Node dependency tree, use the development-only fallback instead of hand-editing `dist/index.js` or introducing a second production bundler:

```powershell
python scripts/frontend_fallback.py
```

The fallback requires any TypeScript 5.x `tsc` on `PATH`, uses `tsconfig.sandbox.json` plus the repository shims, validates relative project imports, and emits inspectable ES modules only under ignored `build/frontend-fallback/`. It does not write `dist/index.js`, does not run Decky's Rollup preset, and does not qualify a plugin package. Its purpose is to let constrained environments make and statically validate normal `src/` changes while keeping the authoritative build path unchanged.

The official build remains `pnpm run build` / `rollup -c`. `rollup.config.js` stamps each successful official bundle with a digest of the frontend sources and build-control files. `scripts/package_plugin.py` requires that digest to match before packaging and excludes the stamp itself from the release ZIP. Therefore a development branch may temporarily carry a stale bootstrap `dist/index.js`, but stale output cannot be packaged accidentally. CI and release always run the pinned Rollup build before bundle smoke and packaging.

## Validation profiles

Use the smallest profile that covers the change. One profile is documented elsewhere because it belongs with what it builds: `--profile store` is under **The artifact the Store builds**.

### Automatic iteration profile

This is the default command after a change:

```powershell
python scripts/qa.py
```

It uses working-tree paths, or the files in `HEAD` when the tree is clean, to select direct pytest dependents, frontend component/core checks, bundling, packaging, and repository guards. Full stdout/stderr and timings are stored under `build/qa/<run-id>/`; the terminal receives only a bounded summary. A non-clean run also writes `qa-failures.json` with the exact failing command and a short tail.

### Focused profile

During implementation, run the narrowest relevant selection. Both halves have one, and they combine into a single run:

```powershell
python scripts/qa.py --pytest tests/test_profiles.py
python scripts/qa.py --pytest tests/test_network_prod.py::test_partial_stream_failure_removes_download_staging
python scripts/qa.py --vitest tests/uiModel.test.ts
python scripts/qa.py --pytest tests/test_profiles.py --vitest tests/providerCatalog.test.tsx
python scripts/qa.py --vitest tests/workflowUi.cheats.test.tsx --name "holds off the flags"
python scripts/qa.py --pytest tests/test_service.py --name "quiesce"
python scripts/qa.py --pytest tests/test_service.py --name "quiesce" --exclude "stop"
python scripts/qa.py --vitest tests/workflowUi --repeat 3
```

`--repeat N` runs the named selection N times, at most ten, each under a name of its own (`frontend-explicit-run2`), and the repository rules once; it is the check for a flake, so a case that fails one run in three is named by the run it failed. Every run is reported and none of them is kept for reuse. It needs a `--pytest` or a `--vitest`, because the whole gate N times is N gates rather than a flake check.

`pytest.ini` supplies the production Python path, so commands are the same on PowerShell and POSIX shells.

`qa.py` is the routed entrypoint and stays the one to use. A few things need pytest directly, and mutation checking is the usual one: break the guard you just wrote, confirm the test that names it fails, restore. That run needs the interpreter `qa.py` itself selects, because the system Python has no pytest:

```bash
./.venv/bin/python -m pytest tests/test_session_protocol.py -q
```

Run it from the repository root. `pytest.ini` puts both the root and `py_modules` on the path, so a test importing release tooling from `scripts` resolves the same way a test importing `ce_decky` does.

`--name` narrows either selection to the cases whose name matches, through each runner's own filter - `-k` for pytest, `-t` for vitest - because one case of the component suite costs a fraction of the file it is in. It needs a `--pytest` or a `--vitest` beside it: on its own it would narrow nothing and leave a run that looks focused and is the whole gate. A name that matches nothing fails the stage and says so, because both runners report it as a success otherwise: `vitest` skips every test in the file and exits green, and `pytest` collects nothing, prints not one character and exits 5. A name is always a phrase, never an expression: for pytest a case matches when its name holds every word of the phrase, in any order and any case, and for vitest when its full name, its `describe` blocks and its own name, holds the phrase as written. The two runners read a filter differently - `-k` is an expression and `-t` a regular expression - so each phrase is turned into what means the same thing in each: for `-k` the words are joined with `and`, a word `-k` reserves (`and`, `or`, `not`) is joined to its neighbours by `_` the way a test's own name spells it, so `could not resolve` finds `..._could_not_resolve`, and a character `-k` does not take inside a word, such as an apostrophe, separates words; for `-t` the phrase is escaped, so a bracket in a case's name is matched as a bracket. A phrase that leaves `-k` nothing to match, such as `not` alone, is refused before anything runs. `--exclude` leaves out the cases a phrase matches, in the same terms, and repeats; it narrows on its own as well, and a run it and `--name` left empty fails the same way one `--name` matched nothing in does. Writing an expression into `--name` is not how a case is left out: a phrase that happened to hold ` not ` used to be read as one, and pytest refused it and ran nothing. `--name` repeats: the cases matching any of them run, so one run reaches a case in each of two files, and the stage fails only when none of them matched anything, so the case count it prints is what says whether each one did. `--vitest` takes a path or a vitest filename pattern and runs the component stage against that alone, which is a file's cost rather than the whole stage's. It type-checks nothing, because vitest compiles through esbuild: `--profile frontend` remains the gate for a frontend change, exactly as the backend profile is after a focused `--pytest`. A pattern that matches no file fails the stage rather than passing empty.

A component query that finds nothing prints the page as rows rather than markup: every element with a `data-testid` and the words in it, then the page's visible text, stylesheet and scripts left out and the whole bounded (`tests/setup/compactDomErrors.ts`). Testing Library's own dump is the container's markup cut at a few thousand characters, and on this panel the cut lands inside the first card, so the rows a failure is about were never printed.

`dist/index.js` is built rather than written, and a failed frontend build removes it. The next run's first stage is the repository check, which then reports it as a missing required file: read that as the build having failed, rebuild with `--profile frontend --stage frontend-build`, and read the failure that stage prints rather than the one the repository check printed. The check names this itself when the bundle is the file that is missing.

Where only the types are in question between two edits, `--stage` runs that one stage of the profile and nothing else, which is under two seconds:

```bash
python scripts/qa.py --profile frontend --stage frontend-typecheck
```

### Proving a regression against an earlier revision

A regression that passes on the commit it was written against says nothing about the defect it was written for, so a review round ends by running the new tests with the production source rolled back to the reviewed head and expecting them to fail. `scripts/qa_baseline_check.py` is that check:

```bash
python3 scripts/qa_baseline_check.py --rev <reviewed-head> --vitest tests/providerCatalog.test.tsx
python3 scripts/qa_baseline_check.py --rev <reviewed-head> --pytest tests/test_github_discovery_prod.py
python3 scripts/qa_baseline_check.py --rev <reviewed-head> --vitest tests/workflowUi --name "the new case" --name "the other new case"
```

`--name` and `--exclude` narrow the selection exactly as they do for `qa.py`, which is what makes a file of a thousand cases affordable to prove a regression in. The revision's own `qa.py` runs the selection, so one too old to take either flag is refused by name with exit 2 rather than read as a run that failed; that revision also reads `--name` by its own rules.

It creates a temporary `git worktree` at that revision, puts this checkout's `tests/` on top of it so the tests being proved are the new ones, shares the restored dependency trees rather than restoring them again, runs the same routed selection there, and prints the tests that failed. The checkout being worked in is never written to, which is what makes it safe in a workflow whose every round ends in a commit, a push and an install onto a device. It exits non-zero when the selection passes at that revision, because a regression that passes there proves nothing, and again when the run fails without naming a test, because a run that could not start is not a proved defect. `--expect-pass` inverts it for a control case: a test asserting behaviour that is deliberately unchanged should still pass at the baseline.

It answers for one half only. That the selection passes on the current tree is what the ordinary routed run already said, and this never repeats it.

### Proving a regression against its own fix

Where the fix is in the working tree rather than in a revision, the same question is asked by breaking the fix on purpose:

```bash
python3 scripts/qa_mutation_check.py --file py_modules/ce_decky/<module> --replace '<the guarded line>' --with '<the line without the fix>' --pytest tests/<file>.py --name <case>
python3 scripts/qa_mutation_check.py --file src/<file>.ts --replace '<text>' --with '<text>' --vitest tests/<file>.test.ts --name '<case>'
```

It replaces exactly one occurrence of `--replace` in one file of this repository, refusing a text that is absent, repeated, empty or unchanged, a mutant that leaves a changed line ending in whitespace, which the run's own `git diff --check` would fail before the test judged anything (write `pass  # removed` rather than nothing), and any path outside the repository, under `build/`, `artifacts/`, `.git` or `node_modules`, or not a regular file, before writing anything. It runs the selection through `qa.py`, where an explicitly named test always runs, then restores the file byte for byte, and its mode, on every path including an exception, Ctrl-C and SIGTERM, checks the bytes are the original ones, and says so. The exit code is the verdict: 0 the mutant was killed, so the test guards that code; 1 it survived, so the test passes for some other reason; 4 no verdict, because `qa.py` reported INCOMPLETE, or its own `qa-summary.json` names no test case that ran and failed: a `--name` that matched nothing, a file that could not be collected or imported, a timeout, or a stage other than the explicit test (the WSL one counts as that test) failing, so the test never judged the mutant; 2 refused. It proves the test fails without the fix and nothing else: that it passes with the fix is the ordinary routed run's answer.

### Full gate

This is the ordinary CI and pre-handoff gate, and the only full one:

```powershell
python scripts/qa.py --profile release
```

Run it in the foreground, one at a time, and wait for it: `build/qa/reuse.json` is a single file with no lock, so two concurrent runs overwrite each other's record of what passed, and the component suite's `waitFor` budgets are written for a machine that is not simultaneously running a gate.

Run this once after focused iteration. It runs the complete Python suite, strict TypeScript, component/core checks, the official Rollup build, built-bundle smoke, the plugin package and its probe, and repository guards. There is no second, package-less full profile: the packaging costs half a second and every production change here ends in an install that wants it, so a choice between the two was only ever a chance to run both.

`--stage` runs only the stages it names, and it may be repeated: `--stage frontend-build --stage frontend-component` runs both, in the order the profile schedules them. A name the profile does not schedule is refused and the message lists what it does schedule. A run that packages also prints the exact `target_plugin_install.py` command for the artifact and digest it just produced, on any host that can install one.

A stage whose inputs have not moved since it passed is reused rather than run again, printed as `REUSED`. The fingerprint is every tracked and nonignored untracked file's path and contents, plus the stage's own command and interpreter and the two restored dependency trees' own markers, so a new file or an edit anywhere invalidates every stage before `git add` too. Staging unchanged bytes preserves the fingerprint, and ignored generated files stay out. Contents rather than timestamps because the gate rewrites `dist/index.js` on every frontend build, with identical bytes, and a timestamp would have it invalidating its own reuse each time it ran. Packaging is never reused, because its work is the artifact rather than its verdict, and neither are the `live` and `direct` provider profiles, which exist to observe somebody else's server as it is now and are the one thing an unchanged tree says nothing about. An explicitly named test or stage always runs too, because naming one is an instruction to run it. `--no-reuse` runs everything regardless.

Two things bound what reuse can cost. The record lives under ignored `build/`, so a fresh checkout has none and the authoritative CI run always executes every stage. And the one stage whose output later stages depend on is the frontend build: a source change moves the fingerprint, so nothing is reused and the build runs, and if it were skipped anyway `package_plugin.py` refuses a `dist/index.js` that is stale for the current sources. That check is about the bundle matching its sources, not about the bundle being untampered: editing the built file directly still packages, exactly as it did before any of this. The official Rollup build is authoritative for `dist/index.js`; constrained development environments may commit normal frontend source/tests after the local fallback, but packaging is blocked until the pinned build has refreshed the source digest.

Because `dist/index.js` is tracked and every profile that builds the frontend rewrites it, run `frontend` or `release` before committing frontend source, and stage the rebuilt bundle in the same commit. A commit of the source alone is followed by the next build rewriting a file that commit already claimed to be finished with, which costs a second commit, a second release run and a second install, and leaves the package that was just verified belonging to no commit.

The complete Python suite uses POSIX executable fixtures, symlink semantics, and POSIX-to-Wine `Z:` conversion. On Windows the runner searches installed WSL distributions and uses one only when Python 3.11+ and the dev dependencies the stage needs are already there. Otherwise the stage is `INCOMPLETE`; it does not run the known-incompatible native suite or attempt privileged OS provisioning. Linux/CI remains authoritative. Never add broad skips to make security/path tests appear portable.

### Reading a screen instead of photographing it

A screenshot is the honest record of a frame and a poor way to answer how many rows fit, whether a button is disabled, or what a footer says. This reads the same screen as text:

```bash
python3 scripts/target_panel_read.py --open --metrics
python3 scripts/target_panel_read.py --testid manage-footer
python3 scripts/target_panel_read.py --json
python3 scripts/target_panel_read.py --reopen --press 'Advanced…' --metrics
python3 scripts/target_panel_read.py --press 'imported-table-33a60e6b:Use'   # reported, and it writes
python3 scripts/target_panel_read.py --press 'cheat-row-1337099264:active'   # a switch, by the name of the control
python3 scripts/target_panel_read.py --choose '<game name> · non-Steam'      # one option of a dropdown, through Steam's menu
python3 scripts/target_panel_read.py --describe review-findings             # one row's whole text and every control in it
python3 scripts/target_panel_read.py --press table-code-footer:Back          # navigation beside a modal's dense block
python3 scripts/target_panel_read.py --press 'Keep it'                      # an answer in a Steam dialog this plugin opened, such as a refused table's question
python3 scripts/target_panel_read.py --wait-for 'runtime-row:Connected' --wait-seconds 60
python3 scripts/target_panel_read.py --wait-enabled 'cheat-footer:Apply' --wait-seconds 120   # until an Apply that greys its screen has ended
python3 scripts/target_panel_read.py --find cheat-row-61 --describe cheat-row-61   # pages to that row, naming every turn
python3 scripts/target_panel_read.py --find-text 'its script has not run yet'      # pages until some row says it, and names that row
```

The count a screen leads with is a row of its own, so it reads as text rather than from a capture: `cheats-summary` is the header of Configure cheats (`1 active (1 script)`, and what the table holds), and `pinned-status` is the panel's line about pinned cheats it cannot draw.

It serialises every surface this plugin is drawing: each row by its `data-testid`, with `rows inside` naming the rows it holds, such as every `cheat-row-<record id>` of `cheat-list`, which are the names `--press <testid>:<name>` and `--describe` take where the same button is on every row, the text actually rendered, the controls beside it with their disabled and focused state, how many of its lines are clipped, whether the panel is drawing its mascot at all, and with `--metrics` the height of each row and of the surface. Buttons that sit in no row, such as Steam's full-width **Load table & start CE** and **Configure cheats**, which carry no test id, are listed under an `untagged-controls` row of the surface they are on, which `--wait-for` and a scoped `--press untagged-controls:<name>` take like any other row. A Steam dialog this plugin opens, such as the question a refused table puts, is Steam's own `ConfirmModal` with nothing of this plugin's drawn in it, so the plugin marks it with the `ce-decky-dialog` class and the reader reads it as one more surface: its words in a `dialog-text` row and its answers under `untagged-controls`, so `--press 'Keep it'` answers it. `dialog-text` is the reader's name for that row rather than a test id in the page, so it is not a scope to press in, and a dialog without the mark, which is all the rest of Steam's, is never read or pressed; `tests/test_target_panel_read.py` holds every `ConfirmModal` in `src/` to the mark. That is a dozen lines where a capture is a megabyte, and it answers the questions a layout change is about. `target_screenshot.py` stays for what a picture is actually for: colour, overlap, and anything about the frame itself.

`--open` opens the quick access panel on this plugin's own page first, through Steam's own `MenuStore.OpenQuickAccessMenu` reached the way `@decky/ui` reaches it, and Decky's own `deckyState.setActivePlugin`. `--reopen` closes it through Steam's own `CloseSideMenus` and opens it again, and it is the one to use after changing anything the backend holds: the panel re-reads the backend when it comes back into view, so a panel that never went away has no reason to have noticed, and reading it then reports the state before the change as though it were the state after it. Both are API calls rather than injected input. Past that first screen, `--press <name>` waits up to ten seconds for a control of that name to be on screen, enabled and uncovered, presses it once, and never repeats a press whose answer was lost; so a button the panel draws only after something ends, such as the start button after a stop, needs no wait of its own. It activates one of this plugin's own controls by the name on it and can be repeated to go deeper, which is how a modal is reached without anybody at the device. **Any of this plugin's controls, and every press is reported.** This is a testing tool, and the screen behind a press that writes is still a screen somebody has to look at, so **Use**, **Apply** and **Delete** are reachable; what that costs is a rule rather than a refusal. Each press is named on its own line as it lands, with the surface it was found on, a run that pressed anything ends with the list of what it pressed in order, and `--json` carries the same list. Repeat that list when reporting what the run found: a press the operator was never told about is the defect the rule exists to prevent, not the press itself. Say it before driving a device that is not yours to write to, and prefer a read to a press where a read answers the question. Two limits remain, and neither is about which name is allowed. A name that is on more than one control presses nothing and reports where each of them is, because **Search** opens the search screen from the panel and spends a provider request inside it, **Cancel** leaves a dialog and stops a running Cheat Engine installation on the panel, and **Use** is on every row of a list; write `<data-testid>:<name>` to name the one row instead, which is how `--press table-row:Search` reaches the search screen and `--press imported-table-33a60e6b:Use` reaches one row's own press. And a disabled control is reported as disabled rather than activated. A running game and the rest of Steam's interface are what still needs the maintainer.

Five more things a device session needs, each of which was a dead end before it existed. A switch is pressed by the name of the control rather than by a label, because Steam draws one as a `div` with no name at all: this plugin marks its own with `data-switch`, the reader reports each one with what it is showing, and `--press <row>:<name>` flips it - without that, a reader could report every row of a screen and reach none of the switches, which is most of what this product is. `--choose <option>` picks one option of a dropdown by the text a reader sees, which is Steam's own context menu rather than anything this plugin drew, so it opens the control, waits for the menu, matches the option, and where it cannot, closes the menu again and prints the options that were there; it is a write and is reported exactly as a press is. `--describe <data-testid>` prints one row's whole text, up to four thousand characters, and every control inside it with its tag, role, classes and `data-` marks, which is both how a finding block several sentences long is read in full and how a control this reader cannot yet name is identified. And `--wait-for <data-testid>:<text>` waits, bounded by `--wait-seconds`, until that row says that: a stop, an install or an activation is a screen that is still doing something, and polling it by hand is how a walk turns into a busy loop. `--wait-enabled <data-testid>:<name>` waits the same way for a control to be ready, which is how the end of an action that greys its own screen while it runs is seen when its words do not change: **Apply** in Configure cheats keeps its name throughout, and `--wait-for` on the summary matched `unapplied` for `applied`. Ready is decided by the press itself, run without clicking: the control has to be drawn, on the screen in front, the only one of that name there, enabled, and on top, which a press requires as well, so a press never reaches **Apply** behind a dialog and a wait never calls it ready there; a switch is disabled by the `data-disabled` mark this plugin puts beside `data-checked`, because Steam's div carries nothing a reader can trust, and a read reports it too. A name on several controls ends the wait unready at once rather than choosing. `--find <data-testid>` turns the pages of the screen in front, **Next ›** until the row is on it or Next is disabled and then **‹ Previous** back to the first page, at most forty turns each way; every turn is a press and is named like one, and a screen with no pager presses nothing and says so. A press returns once the click is dispatched, not once what it asked the backend for has happened: **Clear** was reported pressed seconds before the backend cleared the hold, so a probe read straight afterwards still showed it. Read the outcome through `--wait-for`, or after the backend log says it happened. A modal left open pauses the panel's own running-game detection, so a Home panel read under one reports the game as it was when the modal opened: press the modal's **Close** before reading what the panel says about a game that started or stopped meanwhile. And the text of a row with no test id is not serialised, which is most of Advanced's **Proton and prefix**: what that section draws is the backend's answer to `target_plugin_rpc.py get_ce_launch_capability '[<AppID>]'`, in `observed_proton_tool`, `compat_data` and `game`, and that call only reads.

### What Steam's own JavaScript says the library holds

The panel's game list comes from `SteamClient.InstallFolder.GetInstallFolders` and from `appStore.allApps`, and what those return on a device is not answerable from memory:

```bash
python3 scripts/target_steam_library_probe.py install-folders
python3 scripts/target_steam_library_probe.py library-apps --json
python3 scripts/target_steam_library_probe.py app-details --app-id 220
```

It asks one of those named questions, read only, through Steam's own CEF endpoint in the `SharedJSContext` page, reusing the DevTools client `target_ui_freeze_probe.py` already carries. It evaluates no JavaScript from the caller, injects no input, and prints every field of each record rather than the ones this plugin happens to use, because the field that settles a question is usually one nobody had typed yet. It runs on the device, like every other target helper.

What it is for is comparing Steam's answer with the device's own files: `steamapps/appmanifest_*.acf` is what an install is, and `userdata/*/config/shortcuts.vdf` is what a local non-Steam shortcut is. A disagreement between the two is the finding. One run of this established that a Steam Deck's library offered 39 non-Steam shortcuts while the device's own store held 6, which is Steam syncing a library rather than installs.

### Adding a non-Steam game for a device check

A game that is not a Steam app reaches CE Decky only as a shortcut, because the plugin finds a running game by what Steam says it started. The running client owns `shortcuts.vdf` and overwrites an edit made beside it, so a shortcut is added by asking the client:

```bash
python3 scripts/target_steam_shortcut.py list-tools
python3 scripts/target_steam_shortcut.py add --name '<name>' --exe "$HOME/Games/<dir>/<program>.exe" --compat-tool proton_11
python3 scripts/target_steam_shortcut.py remove --appid <AppID>
```

`add` calls `SteamClient.Apps.AddShortcut` and the setters after it in the `SharedJSContext` page, through the same DevTools client as the probe above, with every value passed as a JSON literal. It refuses before writing anything: a program that is not an absolute regular file, a start directory that is not a directory, a program some shortcut already starts, and a compatibility tool name this device does not declare. The tool name is Steam's internal one, which `list-tools` prints from each `compatibilitytool.vdf` and from the names Steam has already mapped in `config.vdf`, which can include a tool since removed; a Valve Proton nobody has chosen for anything yet is chosen once in Steam's own Properties first. It then reads back what Steam wrote to disk, bounded at 20 seconds: the name, the program through the plugin's own `shortcut_program`, the `Exe` field quoted exactly once, the start directory, the launch options and the tool mapping, and exits 1 naming whichever did not arrive. A shortcut Steam created but then refused to finish is reported with its AppID, so `remove` can take it out. The program path goes in unquoted because `AddShortcut` quotes it itself: a quoted one was stored as `""<path>""`, which the read-back now refuses. `remove` removes only an AppID that `shortcuts.vdf` holds as a shortcut, reports it removed only once every store was read and none holds it, never from a store caught mid-write that could not be read, which exits 1 saying whether it was removed is unknown, and leaves the game's files and its `compatdata` prefix in place. A call Steam does not answer in time exits 1 saying the outcome is unknown, never as a change made or refused. Both are writes to the maintainer's library and are named in the report like any other device mutation. Start the game afterwards with `target_game_launch.py launch --appid <AppID> --shortcut`, which needs `--through-launcher` until a CE Decky profile names the game's target process.

### A test game and a test table, and taking them away again

A check that needs Cheat Engine attached to a program with a table of its own, rather than to one of the maintainer's games, sets that up through production RPCs in this order. Each step is refused until the one before it has happened, and the order was otherwise rediscovered from the code:

```bash
python3 scripts/target_steam_shortcut.py add --name '<name>' --exe "$HOME/Games/<dir>/<program>.exe" --compat-tool proton_11
python3 scripts/target_plugin_rpc.py save_profile '[<AppID>, "<name>", true, null, "<program>.exe"]'
python3 scripts/target_plugin_rpc.py import_table '["<absolute path of the .CT>", null, null, <AppID>]'
python3 scripts/target_game_launch.py launch --appid <AppID> --wait-target
python3 scripts/target_table_switch.py --appid <AppID> --table-sha <SHA-256 of the .CT> --consent
```

`target_table_switch.py` refuses a game with no profile, so the profile comes first, with its target process; `import_table` puts the file in the store but not in the game's library, and the switch selects it by its exact SHA, which is what adds it. Reads and switches then go through `target_runtime_query.py` and `target_runtime_control.py`. Taking it away runs the other way, and again in this order:

```bash
python3 scripts/target_plugin_rpc.py stop_ce_for_game '[<AppID>, "<table SHA>", true]'
python3 scripts/target_game_launch.py stop --appid <AppID>
python3 scripts/target_plugin_rpc.py retire_session '[<AppID>, "<session ID>"]'
python3 scripts/target_plugin_rpc.py delete_profile '[<AppID>]'
python3 scripts/target_plugin_rpc.py delete_table '["<table SHA>"]'
python3 scripts/target_steam_shortcut.py remove --appid <AppID>
```

`delete_profile` refuses while a prepared session is current, and `get_runtime_status '[<AppID>]'` names that session in `prepared.session_id`; `delete_table` refuses a table some profile still selects. A test game with its own table is what keeps a check off the maintainer's games: selecting another table there replaces their exact-SHA consent, which a check is not authorized to do.

### What the gate's suites spend their time on

`qa.py` says what each stage cost and nothing about why. This says which tests those seconds are in:

```powershell
python3 scripts/qa_durations.py --top 25
python3 scripts/qa_durations.py --frontend
python3 scripts/qa_durations.py --json
```

It runs the same suites the gate runs, through the interpreter and Node `qa.py` itself resolves, and adds only a reporting flag: `--durations` for pytest and vitest's own per-file timings for the component suite. The gate's `backend-full` runs the backend on one pytest-xdist worker per CPU and this runs it in one process, so a row is what that case costs alone and the total is the serial sum rather than the stage's own time. It reports the total, the sum of the rows it printed, and each row. `--timeout` bounds it and defaults to fifteen minutes.

Use it before optimising anything about the gate, because the answer is routinely a handful of tests rather than the suite: one run of it found 91 seconds of a 108 second stage in 30 tests out of 906, and the worst of them was a fixture re-summing its own list on every append rather than anything the product does. Two kinds of finding come out of it and they are not the same. A test that is slow by accident is fixed in the test, and the fixture must be proved identical afterwards rather than assumed to be. A test that is slow because it waits on a production interval is fixed by naming that interval and letting the test set its own, and only where the test is about what the code decides rather than about the pacing itself; a test that is about the pacing keeps it. A component case that sits out the panel's own polls and retries, with no interval it could be handed, runs under `onFastClock` from `tests/setup/fastClock.ts`: the timers and the clock are faked and moved ten times faster than real time, so every wait keeps its proportion to every other and the case proves the same order of events in a tenth of the time. A case that fakes timers itself keeps its own. A 429 a fixture serves without `Retry-After` is a minute's cooldown in production, so a backend fixture that refuses a request says how long for, or the case behind it sits that minute out.

A measurement taken with this helper is reproducible and worth recording. One taken by hand, with a stopwatch or a pasted `pytest` line, is not.

### Live provider profile

Live catalog checks are explicit, read-only toward providers, and excluded from ordinary CI. They use the production transport, parsers, acquisition manager, archive inspection, and content-addressed `TableStore`; downloaded files and imported tables exist only below pytest's temporary directory and are never executed.

```powershell
python scripts/qa.py --profile live
```

The fixed cases cover known FearLess attachments, GitHub release assets from an exact repository source, one GitHub repository found by searching the index whose table is committed in its tree, direct Playground files, one current The Cheat Script Yandex artifact, and one VGTimes table through the site's own countdown and challenge chain, which is slow by design. The Playground countdowns run concurrently and each provider follows the full production acquisition/import path. Because provider content and challenge policy are mutable external state, record failures as compatibility evidence and keep deterministic local-server/fixture tests authoritative in CI.

### Direct provider acceptance profile

Use this gate while developing the primary no-interaction catalog workflow:

```powershell
python scripts/qa.py --profile direct
```

It runs only known public artifacts marked `direct_provider`, through production transport, parsing, acquisition, archive inspection, SHA verification, import, and temporary storage. Browser handoff or file-picker fallback is a test failure. Terminal output is one bounded stage summary; full mutable-provider output remains under `build/qa/`. The profile is opt-in, excluded from CI, and never replaces the deterministic tests. A red provider is compatibility evidence to investigate.

### Release profile

Before creating a tag:

```powershell
python scripts/qa.py --profile release
```

`release` is the only full gate, and it creates and verifies the deterministic plugin archive as part of itself. It installs nothing while doing so: the runtime dependencies are the committed `py_modules/vendor`, and packaging refuses a tree that does not match its recorded digest rather than rebuilding one. The tag workflow repeats this profile on Ubuntu; a local pass is preparation, not a substitute for GitHub Actions or on-target validation on SteamOS.

### Authoritative CI results

GitHub Actions is the authoritative complete Linux backend gate for pushed production, build, dependency, test, packaging, and release changes. Inspect it without leaving the terminal:

```bash
PATH="$HOME/.local/bin:$PATH" gh run list --workflow ci.yml --branch <branch> --limit 1 --json headSha,status,conclusion,databaseId
PATH="$HOME/.local/bin:$PATH" gh run view <run-id> --log-failed
```

Every `gh` command in this document carries that `PATH` prefix, and it is
part of the command rather than a note about it: on SteamOS `gh`, like Node, is
installed into `~/.local/bin`, which the non-login shell an agent runs in does
not have on PATH, so the bare command answers `gh: command not found` on the
very device that has it. The prefix is harmless where `gh` is already on PATH.
`qa.py` adds that directory to its own PATH, and `qa.py --check-env` names
where it found `node` and `gh`.

The first is what proves a green run belongs to the exact head, which is the
only thing `AGENTS.md` treats as ready: a plain `gh run list` prints no commit,
so it cannot answer that. On a pull request the required run is the
`pull_request` one on the PR branch rather than anything on `main`. Read it when
the maintainer asks whether CI is green, and after pushing a fix for a run that
was red; a push otherwise ends the work without waiting. When they have asked
for the wait, one command does it rather than a series of them:

```bash
until PATH="$HOME/.local/bin:$PATH" gh run list --workflow ci.yml --branch <branch> --limit 5 --json headSha,status,conclusion \
  -q '.[] | select(.headSha == "<exact-head>" and .status == "completed") | .conclusion' \
  | grep .; do sleep 20; done
```

It ends by printing `success` or `failure`, which is the answer being waited
for; `grep` without `-q` is what puts it on the screen. Five rows rather than
one because a run started after this one, for a head that is not this one,
would otherwise hide it forever.

The runner prints the names of the cases that failed in every stage that failed, read with the terminal's colour codes taken out because `vitest` colours those lines on the CI runner, and, for the first stage that failed and for the first stage that could not run, the runner's own account of the first of them - the assertion, its diff and the file and line it is on - each headed by its stage key and followed by its rerun command. It reads from each runner's own banner rather than from the end of the log: `pytest` finishes with a summary a tail reaches, `vitest` finishes with a count and a footer while the assertion is hundreds of lines earlier, and reading a frontend failure used to mean running the same selection a second time with a filter on the output. A stage that is not a test run, or one that died before it could report, keeps its tail, because there the last thing said is the whole of what happened. Both are needed here: a stage that could not run is what a collection error looks like, its cause is nowhere else in a CI log, and the run directory holding `qa-failures.json` is thrown away with the runner. Reproduce the exact selection through `scripts/qa.py` before editing; do not replace a red required gate with a narrower one. If `gh` is unavailable, use the repository's existing Git credential for read-only GitHub REST calls and never print the token. Documentation-only changes need repository QA, not a CI wait.

### Files in issues and pull requests

`gh` 2.99.0 and later attach a file with `--attach <path>` on `gh issue create`,
`gh issue edit`, `gh issue comment` and their `gh pr` counterparts, repeatable,
with the OAuth token `gh auth login` stores; a reference to the same path in the
body is rewritten to the uploaded URL, and otherwise the file is appended to the
body. It takes images and video only, PNG, JPEG, GIF, WebP, SVG, MP4, MOV and
WebM, which is what a screenshot of the panel for an issue needs. On the Steam
Machine `gh` is unpacked under `~/.local/lib/gh-<version>/` from the
`gh_<version>_linux_amd64.tar.gz` release asset, checked against that release's
`gh_<version>_checksums.txt`, and `~/.local/bin/gh` is a link to it, so an
update is a new directory and a moved link, and the previous one stays to go
back to.

A ZIP cannot be attached from here. The token route to issue attachments,
`POST https://uploads.github.com/user-attachments/assets` with the file's name,
its content type and the numeric repository id as query parameters and the
token as a bearer, undocumented and described by third-party tools, accepts the
token and refuses the type: on 2026-12-06, with
`gh` 2.106.1's token against this repository, a 178-byte `.zip` was answered
422 `content_type is not included in the list of allowed content types` for
each of `application/zip`, `application/x-zip-compressed` and
`application/octet-stream`, and nothing was uploaded. The browser attaches a
ZIP through a route that, by those tools' own account, takes the session cookie
and no token; automating it
would mean keeping the maintainer's GitHub session on the device, which this
project does not do. A test build therefore reaches an issue the way the
section on test packages describes.

## Decky runtime compatibility and upstream watch

`scripts/decky_compat_probe.py` takes an exact plugin ZIP and official Linux
x86-64 Decky executable. It verifies the executable SHA-256, validates the ZIP
through the existing package probe, unpacks it into temporary storage, and
executes `scripts/decky_compat_payload.py` in that runtime. The child exercises
the packaged import graph, real asynchronous HTTP and streaming download with
a local fixture, parsers, compression, offline tables and real access-denial
state refusals. It also starts an innocuous system child through the production
clean environment and proves a cancelled worker is drained on a healthy loop;
that does not exercise Decky's real unload sequence. It creates no plugin
instance, launches no Cheat Engine and reads no user state. Expected structured
results and the process exit must agree.

```bash
python scripts/decky_compat_probe.py --plugin <exact-plugin.zip> --decky <exact-PluginLoader> --sha256 <runtime-sha256> --version <Decky-tag> --output build/decky-compatibility.json
```

Only the reviewed digest in `scripts/decky_compat_pin.json` may run locally.
Unknown candidate executables require disposable GitHub CI; the PyInstaller
resource-tracker diversion is a diagnostic route, not a Decky API. The child has
a temporary home, a clean environment, bounded execution/output and an owned
process group. `--python` is an ordinary Python control and supplies no frozen
Decky evidence. PASS covers the named backend/artifact checks, not real QAM
rendering, controller navigation, Decky lifecycle or every Proton workflow.
`tests/test_decky_compat_probe.py` runs the real packaged pair and a deliberately
broken variant when `CE_DECKY_COMPAT_PLUGIN_DIR` and `CE_DECKY_COMPAT_RUNTIME`
are supplied; `CE_DECKY_REQUIRE_FROZEN=1` refuses missing inputs. Ordinary
validation remains `python scripts/qa.py`, including these tests.

CI retains the Python 3.11 release and Store gates and shares the already-built
package with a focused Python 3.14 job and the pinned actual Decky runtime.
The same job checks the prior v3.2.8 frozen runtime as a compatibility baseline;
fetch it with `scripts/decky_compat_monitor.py fetch-pin --baseline --output
<previous-PluginLoader>`. Its exact digest is also pinned, and its diagnostic
entry route is exercised only in disposable CI. Set
`CE_DECKY_COMPAT_BASELINE_RUNTIME` to that path for the baseline test.
No second frontend/package build is introduced. The new `decky-runtime` job
must pass before publication. Required CI never moves its supported pin based
on a new upstream release.

`.github/workflows/decky-compatibility.yml` answers a different question from
required CI: whether the latest published CE Decky release, however old, still
works in the Decky its users are moving to. It is tied to no CE Decky tag and
runs on a daily timer. `scripts/decky_compat_monitor.py` coordinates it with
standard-library-only GitHub REST calls.

The unit is a pair of exact artifacts: one Decky runtime (tag and `PluginLoader`
SHA-256) and one CE Decky release (version and ZIP SHA-256). The current pairs
are the latest published CE Decky release against Decky's latest stable release
and its newest prerelease, when that prerelease is newer. A new Decky release, a
replaced Decky executable under an existing tag and a new CE Decky release each
make a new pair, and each pair is tested once. A day with no new pair costs a
few API reads. A Decky release whose executable is not attached yet is a pair
that waits. The pair key carries a channel, `github`, because GitHub Releases
are the only place CE Decky is published; it is not listed in the Decky Store.

`discover` reads everything first and writes the ledger only after: the latest
CE Decky release, its `SHA256SUMS`, the archive itself checked by
`gh attestation verify` against this repository's `release.yml`, and Decky's
release feed. A failed read leaves the ledger as it was, and fails the run, so
an outage of GitHub's own API is one mail a day while it lasts; only a pair's
downloads are retried silently, below. Each untested pair
becomes one `probe` job, named `probe (Decky <tag> × CE Decky <version>)`, so
the failure mail names what broke. That job has read-only permission and no
token, because it runs unreviewed Decky executables. It checks out the CE Decky
release's own tag and runs the probe from that tag: the probe reaches into the
plugin's internals, and only the copy written with a release knows that
release, so a newer probe never produces a false failure for an older release.
That makes the probe's arguments and result fields a contract with every
published release; `tests/test_decky_compat_probe.py` holds them. Beside the
candidate run, the same probe runs in the Decky that release pinned in its own
`scripts/decky_compat_pin.json`, which is the control:

| Control (pinned Decky) | Candidate | Recorded as |
|---|---|---|
| PASS | PASS | `COMPATIBLE` |
| PASS | FAIL | `BROKEN`: this Decky breaks this release |
| PASS | INCOMPLETE | `UNVERIFIABLE`: the probe cannot run in this Decky |
| anything else | anything | `PROBE_BROKEN`: the probe or runner broke, not the plugin |
| none, the candidate is the pin | PASS / other | `COMPATIBLE` / `PROBE_BROKEN` |

A release whose tag has no probe, 0.9.29 and older, is `UNSUPPORTED`. A pair
whose inputs could not be downloaded is not judged: it stays untested and the
next run asks again. `STATUS.md` on the ledger branch lists the current pairs,
their result, when and by which run, and each pair's key. That page is the
current answer; a failure mail is only the moment something changed.

A run fails, and GitHub sends its failed-workflow mail, when a new pair is
anything but `COMPATIBLE`, and when a current pair has waited three days
without a result, which is then repeated at most every three days. A problem
already recorded stays silent on later runs and stays on `STATUS.md`. Running
the workflow by hand with `retest` set to a key from `STATUS.md`, or to
`current`, tests those pairs again; nothing else repeats one, and a repeat
keeps the earlier answers in that pair's history. No issues, SMTP credentials
or mail service are involved. The monitor never moves the pin required CI uses:
a `COMPATIBLE` new Decky says the pin can be moved, by a reviewed change.

State lives in this repository, on the dedicated `compatibility-monitor-state`
branch, because nothing else GitHub offers a workflow outlives it: artifacts
expire and caches are evicted. The branch shares no history with `main` and
holds three files: `decky-compatibility.json`, the ledger the workflow reads;
`STATUS.md`; and a `README.md` saying what the branch is. It is never merged,
rebased or turned into a pull request. Every write is one commit holding the
ledger and the page together, made only when either changed, so the page
always describes the ledger it was committed with. Each commit says what
changed, `Track Decky v3.4.0 × CE Decky 0.9.30` or `Record BROKEN for ...`, so
the branch's history is the monitor's log. The ref only fast-forwards from the
commit the run read, so a writer holding an older ledger is refused rather
than writing over a newer one.

Missing or unreadable state fails visibly; never reset it to empty. The ledger
refuses writes at 512 KiB rather than discarding history. `discover` and
`record` alone receive contents-write, and because that permission is not
branch-scoped, the coordinator refuses every write but a tree of the branch's
own three files, a commit with at most one parent, and a fast-forward of that
one branch, and refuses to follow a redirect with its token. `discover` also
reads attestations. Every checkout keeps no credentials.

Enable only after publishing a release that carries the probe, 0.9.30 or newer:

1. In GitHub account Settings > Notifications > System > Actions, select Email
   and Only notify for failed workflows. This account-wide choice also silences
   successful ordinary-CI mail. Ensure the intended account created, last edited
   the cron, or re-enabled the schedule; GitHub uses that actor as recipient.
2. Run this workflow manually on `main` with `initialize=true`. It creates the
   state branch as one commit with no parent, holding an empty ledger, and
   tests nothing; an existing branch is refused, never reinitialized.
3. In Settings > Rules > Rulesets, add a branch ruleset targeting
   `compatibility-monitor-state` with Restrict deletions and Block force
   pushes. The monitor only fast-forwards the branch, so neither rule gets in
   its way, and losing the branch would lose the record of what was tested.
4. Set repository variable `DECKY_COMPAT_MONITOR_ENABLED=true`. Until then,
   scheduled jobs are skipped. Set it false to stop recurring work while keeping
   the ledger. The first scheduled run tests the current pairs. A run started
   by hand always runs, switched on or not, which is how the whole chain is
   checked before the timer is trusted with it.

Coverage is what the probe covers: the packaged import graph, real asynchronous
HTTP and downloads, parsers, offline tables and state refusals in the frozen
runtime. Decky's own plugin loading, RPC and unload, the Quick Access Menu,
controller navigation and Proton are not exercised, so `COMPATIBLE` is not a
promise about them.

GitHub may delay/drop scheduled runs and disables inactive public-repository
schedules after 60 days without activity. Check the Actions page and re-enable
when necessary; ledger commits are not a proven exemption. Native notification,
schedule, Git database and attestation contracts are documented at
https://docs.github.com/en/actions/concepts/workflows-and-actions/notifications-for-workflow-runs,
https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule,
https://docs.github.com/en/rest/git/trees, https://docs.github.com/en/rest/git/commits,
https://docs.github.com/en/rest/git/refs#update-a-reference and
https://cli.github.com/manual/gh_attestation_verify.

## UI test strategy

UI confidence is split into layers so off-target automation does not pretend to emulate Steam:

1. **Pure behavior on every frontend change.** `tests/ts_core_test.cjs` tests archive member import and its password boundary, Steam identity reads against a client that exposes no launch-option setter at all, Proton classification, and fail-closed identity conflicts, without a browser.
2. **Bundle contract on every build.** `scripts/test_dist_fallback.mjs` imports `dist/index.js` with the minimum Decky/React boundary and verifies the plugin factory. Python RPC contract tests keep frontend call names synchronized with the backend.
3. **Component tests for decomposed workflows.** Vitest and Testing Library cover the extracted provider catalog component with explicit Decky API mocks: loading/results/failures, focus order, direct import, cancellation, and the imported-without-consent boundary. Prefer state/action assertions over large snapshots.
4. **Optional installed-browser harness for stable mocked screens.** On Linux/Steam Machine, `python scripts/browser_harness.py` verifies or bootstraps the exact pinned Chrome for Testing archive under ignored `build/browser-runtime/`, exports its executable only to the child QA process, and runs the browser profile; `--profile auto` combines ordinary change routing and browser QA in the same delegated run. `--check`, `--install-only`, and `--stage browser-headless-probe` cover read-only discovery, one-time bootstrap, and exact reruns without system/Flatpak installation. The pin was selected from GoogleChromeLabs `chrome-for-testing` commit `c1decc26ccd28463f6e2fe3c8d490d7a5a13adbd`, then bound to exact archive and executable size/SHA-256; the browser and archive are local QA cache and never enter plugin/source packages. Other hosts may use `CE_DECKY_BROWSER` or normal Chrome/Chromium discovery with `python scripts/qa.py --profile browser`. The probe starts one isolated process group, waits for a JavaScript-set title through loopback DevTools endpoints, records the product version, and stops the complete group before deleting its disposable profile. Build future QAM-sized screen fixtures on the same raw-CDP lifecycle before adding Playwright. Mocked screenshots are presentation regression evidence, not Decky compatibility evidence.
Three shapes of component test have failed on the CI runner and never here, and
both were the test rather than the screen. A press that starts an async action
commits its state on a microtask, so a fake clock advanced in the same statement
races it: flush the press first. And `findBy` waits for the thing it names, not
for what arrives later inside it, so awaiting a row that renders before its data
and then asserting on that data with `getBy` is the same race one level down.
Moving the focus ring is a commit of its own, after the one that rendered the
control it lands on, so awaiting that control and then reading
`document.activeElement` races it in the same way.
Wait for what the answer puts on the screen, and check an absence only after
something proves the answer arrived.

A container is not its contents, which is the same mistake one level out: a
footer whose paging depends on a fetched index is on screen before that index
arrives, so awaiting the footer and then reading an attribute the index
decides passes on a fast machine and races on a loaded one. Wrap the
assertion in `waitFor` rather than the element in `findBy`.

Keep browser tests independent of Steam private DOM/class names. Prefer stable component boundaries and accessible labels. A UI test should fail for a user-visible regression, not a harmless markup refactor.

## Packaging

Create the Decky archive with:

```powershell
python scripts/package_plugin.py
```

The deterministic ZIP is written to `artifacts/CE-Decky-v<version>.zip`. Deterministic here means reproducible from any checkout of the commit, not merely stable on one machine: timestamps are fixed and member permissions are normalized to 0644 or 0755 by the executable bit, because Git records only that one bit and a file left at 0600 in somebody's working tree would otherwise build a different archive from identical content. That is what makes the release attestation something a reader can check against their own build. It includes runtime frontend/backend files, README, licenses, and notices; it excludes source tests, Cheat Engine, tables, and the local frontend source-digest stamp. Packaging fails closed unless `dist/index.js` was produced for the current frontend sources by the official Rollup build, then imports the backend from a freshly unpacked ZIP under Python isolated mode. The release profile also runs `target_package_probe.py` against that exact artifact.

`artifacts/` and staging directories are ignored. Never commit generated archives.

### A build that is older than the release, for testing the updater

The plugin installs its own newer release, and the only way to exercise that
whole path is from a device holding a build the release is newer than. Checking
out an older commit would test the old code, and a debug override that makes
this build claim an older version would put a branch in production that exists
only for a test. So the current tree is packaged with the version strings
stamped below the published release:

```bash
python scripts/build_downgrade_package.py --version 0.9.27
```

Without `--version` it stamps one below the newest release tag the checkout
has, which is the version the published release is offered to; it prints which
release that is, and says so when the version it built will be offered nothing
yet, which is what a build for testing the next release wants.

It refuses a dirty tree, because it rewrites two tracked files and restores them
afterwards and cannot tell its own edit from yours; `--allow-dirty` overrides
that and still restores them. It also refuses a `dist/index.js` that was not
built from the frontend sources in front of it, before rewriting anything: the
bundle stamp is re-taken for the rewritten tree, so a stale bundle would
otherwise be packaged as this tree's and a device check would run the old
panel. The artifact is named
`artifacts/CE-Decky-downgrade-v<version>.zip` so it is never mistaken for a
release, and the SHA-256 it prints is what the install command takes:

```bash
python scripts/target_plugin_install.py install artifacts/CE-Decky-downgrade-v0.9.27.zip --sha256 <printed digest> --expect-version 0.9.27 --replace
```

`--expect-version` is required for this one package and for nothing else. The
installer proves that a ZIP is the exact installable artifact of this checkout,
and a build made to be older deliberately is not that; naming the version moves
what the package is compared against and moves nothing else, so a package whose
own two version strings disagree still fails. The helper prints the whole
command.

The same helper builds a test package for a reporter to try before a release:
`python scripts/build_downgrade_package.py --prerelease test.1` stamps this
tree's own version with that label, `0.9.39-test.1`, and names the artifact
`artifacts/CE-Decky-test-v<version>.zip`. The plugin's updater orders a labelled
version below the plain one and above the release before it, so a device holding
the test build is offered the release of this version once it is published and
nothing older in the meantime; stamped with the plain version it would equal
that release, and an equal version is never offered. It is installed through
Decky's own install from a ZIP, or with `--expect-version` as above.

It reaches the reporter as an attachment the maintainer drags into the issue in
the browser, and nowhere else. No token route uploads a ZIP to an issue (see
**Files in issues and pull requests** below), and the obvious substitute, a
prerelease in this repository, is refused here: it puts a test build on the
Releases page, a `v*` tag starts `release.yml`, and its `release` event started
`readme-badges.yml` until that workflow learned to ignore prereleases. Write the
issue with a placeholder line for the file, have the maintainer attach the ZIP,
put the attachment's link where the placeholder was, and confirm the link by
downloading it and comparing its SHA-256 with the one the helper printed.

From there the run is the real one: open the panel, press **Check now**, take the
orange button, and confirm. What proves it afterwards is the panel reporting the
new version, `target_plugin_install.py authority` agreeing, and the update row in
Advanced. To exercise the manual fallback instead, make the install fail (an
archive whose digest no longer matches is the cheap way) and confirm the panel
names the kept file and offers the release page.

### The artifact the Store builds

This project's release ZIP and the Store's are different build paths, and a
passing `release` says nothing about the second one. The Store build is:

```bash
python scripts/check_store_artifact.py --build
```

It fetches the pinned Decky CLI into ignored `build/`, runs
`decky plugin build -b -e <engine> -o build/decky-store -s directory .` through
podman or docker, and checks what comes out: the members the backend needs, the
notices and licenses that only arrive through the `defaults/` strip, the
committed vendor tree, a `publish` block that would not leave the listing
blank, a version that comes from `package.json`, no table, archive or Windows
binary payload, no development directory, and the same isolated backend import
`package_plugin.py` runs, against the Store ZIP instead. `python scripts/qa.py
--profile store` is the same thing as a stage, and it reports INCOMPLETE rather
than failing on a host with no container engine.

That build copies the whole working directory into `/tmp/decky/<random>` first
and leaves the copy there, so it costs as much of this device's tmpfs as the
checkout does, `build/` included. On 2026-09-19 three copies from an earlier day
plus a two gigabyte `build/` filled the 7.7 GiB tmpfs and the build failed with a
log whose last line is an ordinary `skipping non-regular file` notice and no
error at all. What it looks like is a Store build that broke; what it is, is a
full disk. Check `df -h /tmp` before believing the failure, remove the stale
copies - each one holds this repository's own files, `AGENTS.md` among them - and
run it again.

The CLI version is pinned to the one `decky-plugin-database` downloads in its
own workflow. Moving it is deliberate, because that build is what a submission
is judged by. The builder image is Alpine with Node 20 and pnpm 9, and it runs
`pnpm i --frozen-lockfile` followed by `pnpm run build`, so a lockfile this
repository cannot install there fails the Store build and nothing else.

`-s directory` names the archive and its root folder after the checkout
directory. In `decky-plugin-database` that is the submodule directory, which is
why it has to be added there as `CE-Decky`.

### README preview before a push

Use `python3 scripts/readme_preview.py` to render the current checkout's README
without running the plugin. It sends Markdown to GitHub's API through authenticated
`gh`, downloads the real Shields SVGs, resolves repository images locally, and
uses `browser_harness.py`'s verified Chrome pin on Linux x86_64. The default output
is `build/readme-preview/readme.png`, a 1100 by 650 first-screen preview, plus
`readme.html`, downloaded SVGs and a Chrome log. `--output-dir <directory>` changes
the destination. The layout uses local GitHub-like styling; it checks the content
and badge placement with approximate page styling. The helper uses the existing
DevTools transport to wait for the document, fonts and every image before capture.
Failure to fetch Markdown or Shields SVGs, or to render the PNG, returns a failure
and removes an old PNG.

For a Downloads endpoint that is not published yet, pass
`--downloads-json <path>` with its Shields v1 payload. That explicit preview uses
Shields' static rendering of the supplied label, message and color; the command
reports the override and keeps the other badges live. Without it, Downloads comes
from the README's actual endpoint URL and has the same Shields cache delay.
Authenticate `gh` first with `gh auth login`; the helper also finds an installation
in `~/.local/bin`. It writes no tracked file and uses an isolated temporary browser
profile, stopped and removed after a bounded render.

### Where a helper has to be registered

A helper is registered in two places, and `scripts/verify_repo.py` refuses a
tree that skips either.

This document is the authority for what a helper guarantees and how it is run:
every helper under `scripts/` and `tools/` is named here, or listed in
`UNDOCUMENTED_HELPERS` with the documented helper that runs it, for the few that
have no command of their own.

`AGENTS.md` is where a helper is found. Its tracked-helper table and its route
table are what an agent reads before writing a command, so a helper has a row in
one of them phrased as the question it answers, or an entry in
`HELPERS_OUTSIDE_THE_AGENT_TABLE` with the reason it stays out. Prose elsewhere
in the contract does not count, and that is deliberate: being mentioned
somewhere is how a helper becomes technically present and practically invisible.
Both rules exist because being documented and being findable turned out to be
different things: eleven helpers satisfied the first and none of them the
second, while the gate stayed green.

### The committed runtime dependency tree

`py_modules/vendor` is third-party code and it is committed on purpose, which is
the one exception to keeping generated dependencies out of Git. The official
Decky Store builder copies `py_modules/` exactly as the repository holds it and
has no Python dependency phase, so a tree that is produced at packaging time
reaches this project's own ZIP and never reaches the Store artifact. Rebuild it
from the hash-pinned lock with:

```bash
python scripts/update_runtime_vendor.py
```

It needs an interpreter that has `pip`. SteamOS ships a system `python3`
without one, so the rebuild borrows the cached `.venv` when the interpreter
that started it cannot install, and says which command creates that
environment when there is none. Only the rebuild needs this: `--check` reads
the tree, and `qa.py --bootstrap` works from the system interpreter because
`venv` and `ensurepip` are both present there.

It installs `requirements-runtime.lock` with `--require-hashes --no-deps
--only-binary=:all:`, drops `bin/`, bytecode and `__pycache__`, refuses a
non-pure artifact (`.so`, `.dll`, `.pyd`, `.exe`, `.dylib`), retains
`*.dist-info` metadata and its license files, and records two digests in
`requirements-runtime.vendor.sha256`: the lock's, and the tree's.

`--check` compares both without touching anything and is what `verify_repo.py`
runs on every profile, so an edited tree and a lock that moved without a rebuild
are each refused before packaging. What it proves is that the committed tree is
the recorded one and that the lock has not moved; it does not re-derive the tree
from the index, because that would put a network fetch in every repository
stage. `--rebuild-check` is the stronger form and installs from the lock into a
temporary directory to compare, which is a maintainer command rather than a
gate. Changing the lock means running the rebuild and committing both the tree
and the recorded digests in the same change.

`.gitattributes` stores this tree with `-text` so that line-ending
normalization cannot make a checkout disagree with the digest recorded for it.

### Changing the pinned Cheat Engine release

`docs/SECURITY.md` **Cheat Engine distribution boundary** is the contract: the
packaged manifest pins the exact HTTPS host, byte size, SHA-256 and the SHA-256
of the reviewed publisher's `SubjectPublicKeyInfo`, the installer is never
executed, and no Cheat Engine bytes are in Git or in a release artifact. This is
the procedure for moving that pin, and it is a maintainer step reviewed like a
security-sensitive dependency update, never an automatic manifest source.

The clean installer URL is published nowhere machine-readable and its path
segment is opaque, so it is read out of the artifact rather than guessed. The
download button on the vendor's site serves a third-party download manager
instead, whose filename is randomized per page load, whose bytes differ per
download, and which is signed by a different publisher.

```bash
python tools/inno_setup_reader.py urls <downloaded stub>
python tools/authenticode_verify.py verify <artifact>
```

The first reads an Inno Setup executable's own setup metadata without executing
it and prints the clean installer URL and silent arguments its compiled script
holds. The second computes the artifact's Authenticode digest, has OpenSSL
verify the PKCS#7 signature over it, and requires the signer's public key to be
the pinned one. It pins the key rather than building a chain, so it does not
depend on a trust store and does not soften when a CA changes: a rotated URL
serving the same key is a routine manifest update, and a different key is the
case that stops and is looked at, which is what separates the clean installer
from the download-page stub.

`tools/ce77_extract.py` extracts the reviewed installer's payload standalone,
without Wine, Proton, 7-Zip or any dependency, and is how a format claim is
checked outside the backend.

A manifest change updates the upstream version, URL and allowed host, the
expected and maximum byte size, the SHA-256, the review date, the publisher key
observed during review, and the extractor tests or fixtures the format change
requires.

## Version and GitHub Release workflow

The current development version is synchronized across `package.json`, `AGENTS.md`, and the newest `CHANGELOG.md` heading. `plugin.json` intentionally carries Decky metadata but no duplicate version. Follow the version-session contract in `AGENTS.md`; there is no `Unreleased` section.

An entry goes at the top of the current version, with no blank line between it
and the one below, because a blank line renders the whole section as a loose
list. Write it with the helper rather than by anchoring an edit on text that
changes every round:

```bash
python scripts/changelog.py add "[Fixed] What changed, and why it was wrong before."
```

It refuses a label that is not one of the five, an em dash, more than one line,
and a version heading that `package.json` has moved past. It also dates the
current version today, in both places that carry its date, because a version's
date is when its last change was made.

The current version's date is in two places, `AGENTS.md` and the newest
changelog heading, and moves in both at once; set it explicitly where an entry
should not be what dates the version:

```bash
python scripts/changelog.py date            # today's local date
python scripts/changelog.py date 2026-10-23
```

It changes those two lines and nothing else, and refuses a malformed or
impossible date and a version the two files and `package.json` do not already
agree on, because moving a date is not how a version is changed.

Starting the next version writes it in all four places it lives, `package.json`,
the backend `__version__`, `AGENTS.md` and a new empty changelog heading that the
next `add` fills:

```bash
python scripts/changelog.py version                  # 0.9.32 becomes 0.9.33, dated today
python scripts/changelog.py version 1.0.0 --date 2026-11-01
```

Without a version it advances the last component, which is the only one that
moves before 1.0. It refuses four places that disagree, a version that is not
after the current one, a second component moved before 1.0, a current
version that has no entries yet, because that one is where the change belongs,
and a current version with no release tag `v<version>` in this checkout,
because until it ships every change is part of it. Fetch tags first on a
checkout that may not have them.

To prepare a release without publishing it:

1. Confirm the synchronized development version and date in `package.json`, `AGENTS.md`, and `CHANGELOG.md`.
2. Confirm the newest changelog heading is `## x.y.z — YYYY-MM-DD` and contains only concise labeled outcomes.
3. Write `docs/release-notes/v<version>.md`, which is published as the release description. It is short and for a user deciding whether to update: one sentence on why, one line per change they would notice, in the names on their screen and never how it was done, then how to install it. `docs/release-notes/README.md` states the rules, with examples, and `scripts/check_release.py` refuses a tag whose file is missing or empty. The same text is what the plugin's update window shows before **Update** is pressed, opening sentence first and alone, without the title or `## Install`, so write it for that screen as well as for the release page. Only a version that is released needs one: a version that is skipped keeps its changelog entries and gets no file and no tag.
4. Run `python scripts/qa.py --profile release --bootstrap`; omit `--bootstrap` when lock fingerprints are already current.
5. Review the package contents and checksums.
6. Run `python scripts/check_release.py --tag v<version>`. It is the check the release workflow runs first, so missing or empty release notes, a row left under **Still worth checking** in `docs/FIELD_NOTES.md`, or a pre-release notice left in `README.md` is found here rather than after the tag is pushed.

Only after explicit user approval, and once CI on the exact head is green, create and push the exact tag `v<version>`. It is annotated, with the message `CE Decky <version>`, on that exact head:

```bash
git tag -a v<version> -m "CE Decky <version>" <exact-head> && git push origin v<version>
```

Then wait for the release workflow on that head, the same way as for CI, and read what it published:

```bash
until PATH="$HOME/.local/bin:$PATH" gh run list --workflow release.yml --limit 5 --json headSha,status,conclusion \
  -q '.[] | select(.headSha == "<exact-head>" and .status == "completed") | .conclusion' \
  | grep .; do sleep 20; done
PATH="$HOME/.local/bin:$PATH" gh release view v<version> --json tagName,isPrerelease,assets
```

A stable version is published with `isPrerelease` false and carries `CE-Decky-v<version>.zip` and `SHA256SUMS`.

`.github/workflows/release.yml`, once the tag is pushed:

- rejects a tag that differs from `package.json`, lacks its changelog heading or its release notes;
- restores pinned dependencies from `pnpm-lock.yaml`;
- runs the full gate and its deterministic packaging;
- creates the plugin ZIP and `SHA256SUMS`; the reviewed repository tag is the source authority;
- creates a GitHub build-provenance attestation for the plugin archive;
- publishes a GitHub Release from the already-pushed tag, marking SemVer prerelease versions as prereleases. Its description is `docs/release-notes/v<version>.md`, then the marker `<!-- ce-decky:notes-end -->`, then GitHub's own generated commit list. The update window reads the notes up to that marker (`NOTES_END_MARKER` in `plugin_update.py`), and a regression holds the workflow and the constant to the same string.

Do not create or move tags to repair a failed release. Fix the cause in a new commit, choose the appropriate new version/tag, and preserve the failed workflow as evidence.

## SteamOS development

The permanent SteamOS routing and safety contract is in `AGENTS.md` under **If you are running on SteamOS**, and which helper answers which question is its **Tracked helpers** table. This section documents the reusable tools and commands themselves, one row per helper, and is the authority for what each one guarantees: `AGENTS.md` routes to a helper and never restates it.

Run the bounded preflight once before the first target mutation in a clean agent run:

```bash
python3 scripts/target_agent_preflight.py
```

It names the machine and checks the Python/Git/workspace boundary every host needs beside the Linux/procfs one only the target has, without reading credentials, changing Steam/Decky state, or reaching the network unless `--network` is explicitly selected. Three answers are reported separately, because a desktop gives a different one to each: `repository_ok` for ordinary repository work, `target_host_ok` for whether a helper that reads the live process table can run here at all, which an ordinary Linux desktop satisfies, and `target_ok` for whether this machine is the device, which needs SteamOS. A Linux desktop developing against a Steam Deck answers yes, yes, no, and `docs/REMOTE_TARGET.md` is that arrangement. `host` carries the model: SteamOS reports `VARIANT_ID=steamdeck` on a Steam Machine as well as on a Steam Deck, so the device comes from DMI, where `Fremont` is the Steam Machine, `Jupiter` the Steam Deck LCD and `Galileo` the Steam Deck OLED. The exit code separates the two answers: 0 when both hold, 3 when the only thing wrong is the machine, and 2 for an ordinary failure. To ask nothing but the machine question:

```bash
python3 scripts/host_platform.py --line
```

Every helper that needs the device asks `host_platform` first and refuses a host it cannot run on by name, with exit code 3, before doing any work; `--help` still works everywhere. Helpers with no platform requirement, such as repository QA, packaging, the changelog tool, the CT inspector probe and the TLS probe, run on Windows and macOS unchanged. Repository QA remains `python3 scripts/qa.py`; browser UI QA uses `python3 scripts/browser_harness.py`, which manages the pinned local Chrome-for-Testing cache described above without installing a system browser.

### Reusable target tools

These are permanent development tooling. They are how the plugin is built, installed, probed and captured on a real device, they are not campaign artifacts, and publication does not remove them: at most they are reorganized into another directory. Use each helper only for the guarantee named by its `--help` text or module docstring.

Every row says when to reach for the tool before it says what the tool does, because the question is what an agent is holding and the mechanism is what it needs once it has chosen. `AGENTS.md` **Tracked helpers** indexes the same tools by question and routes to them; this table is the authority for what each one guarantees and how it is run.

| Tool | When to reach for it, and what it then guarantees |
|---|---|
| `host_platform.py` | **Before assuming which machine you are on.** Say what machine this is: operating-system family, SteamOS identity and the Valve model from DMI, and whether the live process table can actually be read rather than merely being mounted. It is the module every target helper calls to refuse a host it cannot run on, `target_device` is the separate answer to whether this machine is the device, and `--line` prints the one-line answer. |
| `target_decky_env_probe.py` | **When you need Decky's own paths and versions and the install authority could not give them.** It is the fallback and never the authority: SteamOS may deny a same-user sibling process the environment bytes, and a directory basename is not an identity. Read only allowlisted Decky version/path variables from the exact live plugin process. |
| `target_package_probe.py` | **Before installing an artifact you have not already proved.** A `release` profile ran this over the ZIP it built, so run it again only for an artifact that arrived some other way or whose evidence is gone. Verify archive structure, identity, and bounded contents for the exact ZIP that will be installed. |
| `target_runtime_query.py` | **When a question is about what the running Cheat Engine holds for a record:** its active state and the value it reads there, `??` where it cannot, which is what a row's `Current` and switch are drawn from. It asks exactly as Configure cheats does when it opens, one `query` per record at the session's next generation through `write_runtime_commands`, then polls `get_runtime_status` for at most the panel's own 96 x 125 ms until the same exact session acknowledges every one, and refuses a session that is not connected, is stale, or whose prepared and reported identities differ, an acknowledgement from another session, and one naming another record. It sends `query` and nothing else, at most 64 distinct records a call, so nothing is switched, written or frozen; like the panel's refresh it appends to the session's control log, so a press in the panel at the same moment can claim the same generation and one of the two is refused. Take record IDs from the table, for which `target_state_probe.py --appid` names the verified file. `--startup` in place of `--record` sends nothing and answers how the last start of that game went: its state, how many actions it completed of how many, every result by the cheat's own name, and under `refused` the ones Cheat Engine did not take, with the reason. It reads the session's last status, so it answers after Cheat Engine was stopped too; the bridge keeps its newest results only, and `results_may_be_missing` says when the first of a start were pushed out. |
| `target_runtime_control.py` | **During an explicitly authorized per-record device test.** `python3 scripts/target_runtime_control.py --appid <id> --table-sha <sha> --commands '<JSON array>' [--out <new-file>]` submits only explicit `set_active` or `set_value` actions, 1 to 64 distinct records a call, through the production host validation; `--help` shows the exact form of one, whose value is text for a switch too. It requires a fresh exact attached session, waits for every exact generation/record ACK before querying, and binds the readback to that same session/SHA. Partial or negative results are reported without retry/rollback; timeouts can follow an applied mutation and require reading the preserved runtime log. It changes the running game through those records, never evaluates arbitrary code and never copies pins, preferences or consent. Every report, a timed-out one included, carries `acknowledgement_seconds`: per generation, the time from the accepted write to the first status sample carrying its acknowledgement, late by up to one poll interval and one status round trip and never early. It waits twelve seconds for the whole batch unless `--ack-wait-seconds <s>` (at most 300) says otherwise, which is how a batch slower than that is measured. The read-only query helper remains query-only. [TABLE_REPAIR.md](TABLE_REPAIR.md) carries the test procedure. |
| `target_table_switch.py` | **To move a game onto one exact table under an agreed device test, such as a repaired copy, and start Cheat Engine for it.** `python3 scripts/target_table_switch.py --appid <id> --table-sha <sha> [--consent] [--out <new-file>]` runs the production RPCs in the one order the backend accepts: before anything is stopped, `inspect_table_sha` and `list_blocked_tables` prove the destination is a stored, readable table not marked as not working, and the game's Proton build has to be observed wherever Cheat Engine is running or `--consent` is given; then `stop_ce_for_game` with Auto-load held if `get_ce_launch_capability` names the game as owning a Cheat Engine, including one recovered after a reload, or a bridge is connected, refusing to go on before anything is selected unless the stop proves Cheat Engine gone and confirms every active record was put down, and refusing outright when that ownership cannot be read; `save_profile` with the game's own name, shortcut flag and process, which is what selects a table, since `associate_table` only adds one to the library; with `--consent`, `set_execution_consent` for that exact SHA; then, only with consent in place, `launch_ce_for_game` through the Proton build `get_ce_launch_capability` observes the game running under, and `get_runtime_status` until the bridge reports this table loaded and attached, for at most two minutes. Every answer is in the report, a failed step stops the switch and names itself, and nothing is retried, because a stop or launch that timed out may still have happened; a launch whose answer was lost on the way back is decided by that wait for the bridge rather than reported failed, since the socket has closed under it while Cheat Engine went on to start. It copies no remembered cheats, pins or values and switches no record on; `target_runtime_control.py` does that afterwards. `--selected` in place of `--table-sha` reads the table the game already has selected from its profile and refuses a game with none, which is how Cheat Engine is started for the current table without changing it. `--consent` grants execution permission, so it belongs only to the test the maintainer agreed to. `--snapshot <new-file>` first records the game's profile and the tables the store holds, and is never written over an earlier one; given alone, `python3 scripts/target_table_switch.py --appid <id> --snapshot <new-file>` records and changes nothing, and that is the form to take before the test imports anything, because a table imported for the game joins its library at once and a snapshot taken after it counts that table as the game's own; `python3 scripts/target_table_switch.py --appid <id> --restore <snapshot> [--test-table <sha> ...]` puts the game back: it stops this game's Cheat Engine with the same proof and retires the test's session, withdraws the test's consent, and selects the snapshot's table with its consent, its remembered cheats, the values configured for them and Auto-load, which a check that starts a table with a shorter set of cheats changes. Cheats the backend refuses to take back are named under `not_restored` with its reason while the rest is still restored, except that Auto-load then stays off rather than start the table with the check's cheats, and a snapshot from before cheats were recorded in one leaves them alone. It deletes only the tables named with `--test-table` as ones the test produced, and of those only the ones the store did not hold before, no profile selects and no other game's library holds; a table arriving after the snapshot says when it came and never who brought it, so every other new table, one the maintainer imported for the same game included, is named under `kept` with the reason and left, as is a named SHA the store does not hold, so a mistyped one is not read as cleaned up. Without `--test-table` it deletes nothing. Pins and the explicit startup list are compared rather than set. The table a game had before, and the tables its library and history remember, have no backend call that sets them: the report compares them under `not_restored` rather than claiming them back, and `ok` speaks only for what it could restore. Its stop holds Auto-load for the rest of that run of the game, as every stop this helper makes does, and switching Auto-load on is the backend's answer to that hold: it releases it, and an open panel can then start Cheat Engine again in the game still running. So while `get_ce_launch_capability` reports `run_holds.autoload_held`, or cannot say, Auto-load the snapshot had on is left off and named under `not_restored` with the reason, outside what `ok` speaks for; switch it on in the panel once the game has exited. It leaves the game running; `target_game_launch.py stop` ends it. |
| `target_table_memory.py` | **When active records do nothing and the agent needs actual address evidence.** `python3 scripts/target_table_memory.py --appid <id> --table-sha <sha> --executable <exact-path> [--recipe <json>] [--out <new-file>]` binds the live selected table, a production-inspected blob, an unambiguous AppID/target/start-time identity, the exact executable file/mapping and its SHA. It opens process memory read-only, checks identities again afterwards, and bounds typed reads, pointer walks, module scans and candidate discovery. JSON recipes are data, with exact table/executable digests; incomplete or ambiguous results confer no address authority and no compatibility verdict. It neither executes a table nor writes game, Steam, profile or consent state. Reports may hold private paths and memory values: keep them under ignored incident directories. The format, limits and interpretation are in [TABLE_REPAIR.md](TABLE_REPAIR.md). |
| `table_repair.py` | **When an agent needs a table's static dependency inventory, decoded scripts or a reviewable local address correction.** `python3 scripts/table_repair.py inspect <table> --sha256 <sha>` lists controls, scans and literal candidates without evaluating code. `extract <table> --sha256 <sha> --record <id> [<id>...] --output-dir <new-dir>` exports decoded script text with its source and file digests, checking all requested IDs before creating the new directory. `derive <table> --recipe <json> --output <new-path>` checks the exact source digest and expected literal occurrence counts, refuses signed/ambiguous tables, preserves all content outside script/address text, validates the result through the production inspector and exclusively creates a separate file. The derivation report contains both digests and a bounded diff with an explicit completeness flag. It never imports, authorizes or executes the result; the edit's extent does not prove address correctness. [TABLE_REPAIR.md](TABLE_REPAIR.md) is the agent procedure. |
| `target_plugin_rpc.py` | **To make the live backend do something.** One bounded call to one method on the loaded plugin, through Decky's own authenticated socket, with the answer or the backend's own refusal printed as JSON. It is for behaviour that exists only in the running process and cannot be reached by replacing files or reading state: starting an owned self-test so that a stop can be observed against it, or a search that arms the background listing pass. Positional arguments are one JSON array, and the method names are the ones `src/api.ts` maps. It writes nothing itself; what the named method does is that method's business, so a mutating method is a mutation. Reach for the read-only probes first for anything they already answer. `launch_ce_for_game` is refused here for a game whose Auto-load is off ("This panel is from before CE Decky was updated, so it cannot say whether you asked for this start"), because a start has to come from a press in a current panel; `target_table_switch.py` makes that press through the backend's own order, so a device check starts Cheat Engine there. The panel reads its status when it is opened and after its own actions, not on a timer, so a call that changes what it shows, such as `set_autoload`, is invisible to an open panel and to what that panel decides next: `target_panel_read.py --reopen` before reading it or before expecting it to act on the change. One call at a time: Decky holds a single websocket and a new connection closes the one it had, so of two started together the first lost its answer (`Decky websocket closed before the RPC completed`) although the call itself ran, and a check that needs two calls in flight reads its outcome from the backend log rather than from the helper that lost its answer. Every call also takes that socket from Steam's own Decky UI, which takes it back five seconds later, and a call of this helper still in flight when it does loses its answer; by Decky's source, anything the open panel asks for meanwhile is answered that much late. `docs/FIELD_NOTES.md` carries the source. |
| `target_plugin_install.py` | **To find out whether a live Decky holds this plugin, where it lives, and to replace it.** `authority` is also the first question of any device session and the source every probe below takes its paths from. Resolve exact install authority from Decky's authenticated live inventory/backend, falling back to the last durable XDG install record only when Decky is unavailable, and report the digest of the frontend bundle as installed beside the `settings_dir` and `user_home`, which is where the state and launch probes should take those paths from. The live backend holds those two; the recorded fallback reports what the install validated against that backend and wrote down, checked again against the filesystem and reported as absent where it no longer holds, with `source` saying which of the two answered. That fallback is the one moment they are wanted, because a consumer that reached it has already failed to ask the backend; or install/replace the exact ZIP, verify installed members/backend identity, and reload the frontend. Install reports the Steam AppIDs running before and after because reload can disrupt controller input. It prints one summary line; `--json` prints the full report. `--remote USER@HOST` installs on a device across the network instead: it sends this exact artifact to the mirror of this checkout there and runs that device's own copy of this helper against it, refusing when that copy is not this source. |
| `target_plugin_log.py` | **When a question is about what the backend actually did.** Decky writes one log file per plugin load, names it for the moment of that load and keeps only the last few, so the file to read has a different name after every install: this finds the newest by write time rather than by name, tails it bounded, and filters it, instead of `ls -t` piped into `grep` against a path that changes underneath the next call. The log directory is derived from the plugin root, which is Decky's own sibling layout, and the root comes from what the installer recorded when neither `--plugin-root` nor `--log-dir` is given, so a reader in the middle of an incident does not have to look it up first; `--log-dir` overrides both. `--journal` reads the same records out of the system journal instead, which keeps them across a reload, a webhelper restart and a reboot, and is therefore the only route to a session that an install has already rotated away; `--since` bounds how far back it looks. `--frontend` reads what the Quick Access panel recorded, from the copy the panel flushes as it goes rather than the one that dies with its renderer. `--updater` reads what the plugin's own detached installer did: an update replaces this plugin, so everything from the install onwards happens in a process that outlives the backend whose log the rest of this reads. Read-only: it never writes, rotates or removes a file. |
| `target_device_timeline.py` | **When the question is what happened to the device around Decky, usually in a boot that is already over: who the out-of-memory killer took, what Decky's service left running, what was installed and from where, what crashed, when it slept or rebooted.** One line per event in time order under a header per boot, with a line naming the day wherever a boot that spans days reaches another one, from the system journal read as the operator's user: earlyoom's kills with the process's resident size and the memory and swap left at that moment, its escalation and whether the process exited, and the kernel's own OOM kills (`oom`); earlyoom's periodic readings (`memory`); each service unit's stops and starts with exit status, result, the processes left running after the stop and found left over at the next start, and its memory and swap peak (`unit`, `plugin_loader` and any `--unit`); Decky's own loader records, installs with their source and version, uninstalls, loads (one line per loader start), a backend SIGKILLed after its stop request, refused reloads collapsed with a count, the webhelper crash count that makes Decky stop itself, and every warning or error it logged (`decky`); coredumps and segfaults (`crash`); power key, suspend, resume, reboot (`session`). Repeats of one record within a minute are one line with a count, and a process killed over and over is one line naming the largest. A source the user may not read is named under its boot rather than read as a quiet one. Command lines are never printed, only process names. `--list-boots`, `--boot N` (repeatable, or `all`), `--since`/`--until` in journalctl's syntax, `--only oom,unit,...`, `--json`. Read only. `python3 scripts/target_device_timeline.py --boot -1 --only oom,unit,decky` |
| `target_game_launch.py` | **When a device check needs a game running, or needs it ended:** `launch --appid <id>` hands Steam its own `steam://rungameid` for a game that is not running, only while no game Steam launched is running at all, and waits until a process environment declares the AppID the way the plugin reads it, `declared_library_app_id`, which for a Proton shortcut is its compatibility data directory. That is declared as Proton starts, before the program a table attaches to exists, so `--wait-target` goes on waiting inside the same `--wait-seconds` until the profile's target process is present by `game_target_state`, the supervisor's own test, and exits 1 where it never is; a shortcut's gameid comes from the plugin's profile for that AppID, or from `--shortcut`/`--steam-app` where no profile names it, never from the number. A profile is not an install, so `launch` first asks the plugin's own `local_library` and refuses a game this device does not hold, because Steam's URI for one offers to download it; it starts a shortcut only when the program it names is the profile's own target process, or that process is a file in the program's own folder no more than three folders down, which is where an Unreal game keeps it, because a store front's launcher is on the disk whether or not the game is and may install it, and neither its name nor whether it is a Windows program tells one apart. `--through-launcher` starts any other shortcut, for a game known to be installed. `stop --appid <id>` ends that game's own processes by PID, every one the plugin's own `declared_library_app_id` reads as that AppID or whose `SteamGameId` is its shortcut gameid, so a shortcut that calls itself a store app is never ended as that app, never one of CE Decky's own and never itself or a process above it, and refuses while CE Decky's Cheat Engine is still attached, because that stop is the panel's to make. `--stop-ce` makes that stop first through `stop_ce_for_game`, as the panel's Stop does with Auto-load held, and ends the game only once the backend proved Cheat Engine stopped and its processes have left; anything short of that leaves the game running and says why. TERM first, KILL only to what is still there after `--wait-seconds`, and the game is called stopped only once none of its processes is left: what outlives KILL is named and the command exits 1. Starting a game is the maintainer's to ask for. |
| `target_state_probe.py` | **When a question is about what the plugin currently holds for a game:** its selected and previous table SHA, consent, auto-load, pins, remembered state, sessions and owned launches, which games a stop holds from starting a table or from Auto-load (`run_holds`, as the file has them; a hold the backend could not save is only in its capability answer), and what its provider caches hold. Reach for this before reading `profiles.json` by hand, which is the same answer without the bounds or the correlation. Correlate bounded config/profile/session/runtime/launch state using exact `DECKY_USER_HOME` and settings paths, taken from the install authority unless given, and say which AppIDs are running now and what each profile selects. Each profile also says whether this device holds its game, `on_device` from the plugin's own `local_library`, and a shortcut what it `starts` and whether that is the game's own target process, `starts_the_game`, because a profile outlives its game and a shortcut to a launcher is on the device whether or not the game behind it is. `--device-check` answers which games a live check can be run on instead of the snapshot: `fits` holds each game `target_game_launch.py launch` would start whose selected table is held, authorized, has worked and is not marked not working, with what Auto-load would replay for it counted by kind, the most first, and `does_not_fit` names under `against` everything that stands against each of the others, a store that could not be read included. It names the program each one starts and leaves telling an emulator from a game to the reader. Each profile also counts its own table library: `tables_held` in the table store, `tables_worked` with a positive record no later failure has undone, and `tables_not_working` marked so, each None rather than 0 where its store could not be read, which `table_evidence_errors` names; with `--appid` the same is listed table by table, with the game version each worked on. The backend's further comparison of that version with the game's current build, which can turn a green into a retest, is not repeated. Without `--appid` it reports the running AppIDs and a bounded summary per profile, which is the route from a running game to the table and target process it is configured with; with one it adds that game's remembered records, pins, configured values and explicit startup list one by one, its session, runtime and owned-launch correlation, and `selected_table`, the path of the selected table's file given only after the store's own SHA-256 check, or the reason it could not be; with `--startup-plan` beside it, the exact actions Auto-load would carry for that game, from the production planner. `--compatibility-migration <dir>` answers one question instead of the snapshot, for a version that changes the shape of `state/table_compatibility.json`, which that version rewrites once when it loads: run before the install it writes nothing on the device and keeps, under `<dir>` (ignored `build/incidents/`, since it holds device paths), the file's exact bytes and the shape the new reader makes of them; run again with the same `<dir>` after the install it reports `matches_preview`, whether the file now holds exactly that, and `backup_is_original`, whether the kept backup is byte for byte the file it replaced. |
| `target_ui_freeze_probe.py` | **When the quick access panel or Steam itself has stopped responding.** Say whether Steam's UI is still executing JavaScript and, for a page that is not, break into it and print the call stack that wedged it. Read-only: it evaluates one constant expression, injects no input, and `--resume` lets a paused target run on. A wedged Steam UI takes the controller with it, so this is the only way to learn anything before the power button. |
| `target_screenshot.py` | **When the question is what the user is actually looking at.** It is also what to reach for instead of asking the maintainer to photograph the screen. Capture a composited Gamescope frame containing Steam/Decky UI, or the game-only base plane. `--tile` cuts one plugin window out of that frame as a published lossless screenshot instead. `--remote USER@HOST` captures on a SteamOS device across the network and keeps the frame here, with no checkout needed at the far end. |
| `target_ui_layout_probe.py` | **When a screen may not fit the display it is on.** A handheld gives a page 534 CSS pixels of height where a television gives 844, and that difference is what pushes a heading or a footer off the screen. Report the CSS viewport Steam's Game Mode gives each of its pages, the device pixel ratio behind it, and the height this plugin's own panel and any open modal actually occupy against it. Read-only over Steam's CEF endpoint: it measures and changes nothing. This is what says whether a screen fits, because a screenshot is in output pixels and the scale between the two is exactly the unknown. |
| `target_archive_probe.py` | **When an import fails on the device and nowhere else.** The host 7-Zip is a target tool with its own version and behavior, and it is the half of archive support that off-target regressions cannot cover. Exercise the production 7z adapter against the target host tool with a disposable benign archive. |
| `target_ce_launch_probe.py` | **To prove Cheat Engine actually starts, without a game, a table or a person at the device.** It is the agent-verifiable half of an attached launch; the other half needs the maintainer. Exercise the production CE/Proton launch and bridge path in its bounded self-test mode. `--table <path>` puts an exact `.CT` in front of that Cheat Engine instead of the synthetic one, and the report's `bridge` block then answers `table_load_state`, `table_load_error`, `table_load_route` and `address_list_count` for it: the bridge loads the session table in its bootstrap, before the attach and without depending on a target process, so this says whether this exact Cheat Engine opens this exact table with no game, no profile, no consent and no Steam state. Measured on the Steam Machine at 4.1 s per table, three runs. It does not inspect the bytes first, so it can be pointed at a file the table store would refuse, and the load runs the table's own Lua and Auto Assembler exactly as the production bridge does, so it is execution rather than inspection. |
| `target_ce_lua_probe.py` | **When the question is what Cheat Engine itself does inside Wine, rather than what the plugin does around it.** Runs the plugin's registered Cheat Engine directly with a Lua probe: `--lua <probe> --appid <AppID> --target <program>.exe` joins a running game with the prefix, Proton and display its own process carries, the process chosen by `argv[0]` and by its environment declaring that AppID; `--lua <probe> --tutorial i386|x86_64 --proton '<tool name>' [--new-wow64]` starts Cheat Engine's own tutorial in a scratch prefix under `build/ce-lua-probe/`, a 32/64-bit pair needing no game. The copy of Cheat Engine is made once per executable SHA-256 under `build/ce-lua-probe/`, its `main.lua` loads the probe before Cheat Engine's own and `autorun/versioncheck.lua` is left out because its modal form blocks the rest; the installation itself is never written. The probe gets `CE_LUA_PROBE_TARGET` and `CE_LUA_PROBE_OUT`, writes its report there and calls `closeCE()`; the helper waits for it, bounded by `--timeout`, prints it, and ends this copy's Cheat Engine and tutorial by PID in this run's prefix only, then a scratch prefix's wineserver, never the game or the plugin's own Cheat Engine, and deletes that scratch prefix, about 300 MB, keeping the run's report and logs; only a directory named `prefix` under `build/ce-lua-probe/` is ever deleted. `scripts/ce_lua_probes/modules.lua` answers whether this Proton's Wine lists the target's modules for Cheat Engine at all, the question each new Proton gets for the 32-bit module fill (`docs/FIELD_NOTES.md`): run it with `--tutorial i386` and `--tutorial x86_64` on that Proton. `--sample-rss` is for a probe asking whether Cheat Engine's memory grows: it records Cheat Engine's `VmRSS` and `VmSwap` once a second into `rss.tsv` beside the report, prints the first, peak and last, and waits for Cheat Engine to exit instead of for the report to stop growing, because such a probe pauses between writes; its bound is 300 seconds unless `--timeout` says otherwise. Such a run is complete only when Cheat Engine exited inside the bound and the report ends with a `done` line: otherwise what was measured is still printed, marked `INCOMPLETE`, and the exit is 1. A probe that logs `phase<TAB><name><TAB><epoch>` and `end<TAB><name><TAB><epoch><TAB><operations>` also gets one line per phase, the size at its start and end, what it grew by and that per operation, read from the samples nearest each mark. The measurement is taken from outside because inside Wine `/proc/self` opened from Cheat Engine's Lua is wineserver. `scripts/ce_lua_probes/memory_growth.lua` is that probe: timed phases of one repeated operation each (idle, a failing and a working Auto Assembler switch, `getProcessIDFromProcessName`, a record read, `executeCodeLocalEx` on a `user32` call, `openProcess` of the open process, and a byte-array `createMemScan` over the main module or every executable region), each logged with its wall-clock start and end so its rows in `rss.tsv` can be found: `--lua scripts/ce_lua_probes/memory_growth.lua --tutorial x86_64 --proton '<tool name>' --sample-rss`; its six default phases take about three minutes, which fits the 300-second bound. `--probe-arg` hands a probe one line as `CE_LUA_PROBE_ARG`; this one reads it as the phases to run after idle and their length, `--probe-arg 'reopen,memscan@120'`, because every phase does not fit one 300-second run. Against a running game (`--appid`) it allocates one byte in the game for its scripts' symbol, which is a write to name in the report. Exit 0 with a report, 1 without one, 2 refused. The probe runs inside Cheat Engine with the game open, so it is execution: read-only probes are the ones to write, and one that writes is a device mutation named in the report. |
| `target_session_cost_probe.py` | **When the question is what a running session costs the device.** Measure what one session costs on the machine it runs on: CPU time per process across one bounded window, grouped into Cheat Engine, `wineserver`, the plugin backend, the game, Decky, Gamescope and Steam, with the frame rate read from the live Gamescope statistics pipe over the same window. The same window also carries the backend's own repeating-path counters read at each end and never inside it, per-process wakeups, runqueue delay, resident memory and byte counters where the kernel allows them, package power, GPU load, clocks and temperatures sampled across it, the CPU pressure delta, and the size of the process table. `--out <path>` writes the report to a file as well as to stdout, which is where a reading worth comparing goes. Read-only. |
| `target_primitive_bench.py` | **When the cost is suspected in something the session repeats rather than in one action.** Time the production primitives a live session repeats, on the machine it runs on: the process-table walk, the supervisor's scan, the one-second baseline check, the Proton inventory and the Cheat Engine hash. Reports median and p95 of per-thread CPU and wall time with the size of the process table beside them, and what each pass would cost at a one-second and a three-second cadence. Read-only. A primitive whose inputs were not given is left out rather than run against an invented one, and the Cheat Engine executable is taken from the live backend when it is not named. |
| `target_prefix_probe.py` | **When a compatibility prefix has to be named and never guessed.** Ambiguity is reported as ambiguity: a probe that resolves one by preferring a candidate is how the wrong game's prefix gets written to. Resolve an exact existing compatibility prefix from Steam library authority without mutation. |
| `target_tls_probe.py` | **When a provider fails in a way that looks like the network.** It separates this device's trust store and the production TLS context from the route and the operator, which otherwise present identically. Exercise the production TLS context with one bounded verified HTTPS request. |
| `target_webhelper_threads.py` | **When the freeze probe itself gets no answer, because CEF is not responding at all.** Print what every `steamwebhelper` thread is doing, read from `/proc` rather than from the debugger: name, scheduler state, kernel wait channel, and processor time across two samples, which is the one reading that separates a thread spinning in a loop from a thread waiting on something. Chromium names its threads, so `CrRendererMain` is identified without symbols, and a renderer whose command line still says `zygote` is named from its threads instead. Unprivileged and read-only: no debugger is attached, no thread is stopped, no input is injected, and nothing about Steam, Decky or a running game changes, so it is safe to run while the UI is wedged, which is the only time it is worth running. `parked` is a futex wait and means "waiting for something": normal for a pool worker, a finding for a main thread that will not draw. `--stacks` additionally asks `eu-stack` for native frames. On the Steam Machine this works as the ordinary user for every webhelper process, renderer included, which `kernel.yama.ptrace_scope=1` was expected to refuse and does not; frames arrive as bare addresses where Steam's binaries carry no symbols, and a per-thread walk failure is an unwind-information limit rather than a refusal, so success is judged on whether frames came back. Where none did, the report gives the reason and the elevated command instead of going quiet. `python3 scripts/target_webhelper_threads.py --interval 2` |
| `target_incident_capture.py` | **When something has gone wrong on the device and nothing has been recovered yet.** One bounded, read-only pass over every part of **Capturing an incident**: the whole frame, the freeze probe, two webhelper thread samples a few seconds apart (`--thread-gap`) with what spins in both named in `notes.md`, the backend log, from which `notes.md` also takes the last call the panel made, which dates when its JavaScript stopped, and where the attached game went away, the journal for two hours, the panel's and updater's records, the plugin state probe, the last 3000 lines of Steam's `cef_log.txt` from the `user_home` the live plugin reports, and a support bundle from the backend's own `create_support_bundle`, copied in (`--no-bundle` skips it; like the button, it prunes the oldest bundles). A failed step is recorded and the capture goes on. It never restarts, reloads or kills anything. `python3 scripts/target_incident_capture.py '<symptom>'` |
| `target_webhelper_recover.py` | **When the Steam UI is wedged, the incident is captured, and the maintainer cannot restart Steam because the wedge took their controls too.** Samples the webhelper threads twice and refuses unless a main thread spins in both and Quick Access runs no JavaScript, and unless `--incident` names a capture from `target_incident_capture.py` written within half an hour (`latest` takes the newest). It then sends SIGTERM by PID, rechecking each process's start time first, to every renderer whose main thread spins; only if Quick Access still does not answer after 20 seconds does it end the webhelper's browser process too, and it waits up to a minute for Steam to start a new one. It never matches by pattern and never signals the Steam client, Decky's loader, Cheat Engine or the game. What it did, and the AppIDs running before and after, are appended to the capture's `notes.md`. Exit 0 is a UI that answers again, 1 a refusal, 2 a recovery that is still the maintainer's. `python3 scripts/target_webhelper_recover.py --incident latest --dry-run` |
| `target_memory_watch.py` | **When Decky, this plugin or the whole device is slow, swapping or unresponsive, and what is holding the memory is the question.** Sample the loader, every plugin backend and the machine's free memory and swap on an interval, one line per sample, with `--out` appending the same samples as JSONL for the curve. Reads `/proc` only: no plugin is called and nothing about Decky or Steam is changed. Leave it across the session that is suspected, because a climb is only attributable with its rate and its trigger, and a reboot takes both. Attribution is by process: the loader relays for every plugin, so a loader that grows is not evidence about any one of them. `python3 scripts/target_memory_watch.py --seconds 7200 --interval 60 --out build/memory-watch.jsonl` |
| `target_loader_death_probe.py` | **Whether an exact CE Decky package leaves when Decky's loader dies under it, against Decky's real plugin host.** It never touches the live loader, which is root's and holds every other plugin: it starts a private one from the device's own `PluginLoader` as the operator's user, through the resource-tracker route `decky_compat_probe.py` uses, holding exactly this package through Decky's own `PluginWrapper` (`target_loader_death_harness.py`), so the shape is the service's: bootloader, loader, `multiprocessing` forkserver, plugin. Everything the plugin writes stays in `build/loader-death/<stamp>-<version>/`, beside the `report.json`, because the harness moves the Steam user's home into it before Decky's `initialize()` runs. `--scenario` names the death it stages, each against a loader of its own: `forkserver-then-loader` kills the forkserver alone, which the plugin must survive, then the loader; `loader-only` kills the loader alone, as an OOM kill does, which leaves the forkserver alive and the plugin's parent unchanged, because the plugin holds the forkserver's "alive" pipe. The default `both` runs the two in turn, with a directory each. After the loader's kill the plugin must leave within `--wait` seconds having logged `backend.loader_lost`, and the identity of each process is read again before its signal. The loader's kill is delayed by up to one poll interval, drawn per run, because everything before it is timed identically and the time to leave would otherwise be the probe's own phase in the watch's one-second cycle; one run's figure is therefore one point of that cycle, and only several runs say anything about its spread. Each run prints one line, naming the scenario, the runtime's digest, both outcomes, how long the plugin took to leave and its resident size meanwhile; a package without the watch is the control, stays, and is killed by the probe with how much it grew and how much of a core it spun. Exit 0 when every run behaved as required, 1 otherwise, 2 when it could not run. The runtime defaults to the one beside the installed plugin's homebrew root, as `target_plugin_install.py authority` reports it. `python3 scripts/target_loader_death_probe.py artifacts/CE-Decky-v<version>.zip --sha256 <exact-sha256>` |
| `target_snapshot.py` | **When a number or a failure is about to be reported and needs the machine it came from.** Record one bounded read-only snapshot of the host: platform, tool versions, Decky environment variables, the directories this plugin and Steam own, and the TLS trust store. |
| `table_ui_probe.py` | **Before assuming a real table is usable in Game Mode.** A table with thousands of records can put its controls out of reach of a controller, and that is a property of the table rather than of the code. Report whether a real table's controls stay reachable in the QAM control browser, through the production CT inspector and without executing anything the table carries. It also reports how many of a table's records the picker draws as a plain switch rather than a list, the keys each of those writes for off and on, and the two-entry lists whose labels the switch vocabulary could not place, which is what a change to that vocabulary is judged on. `--summary` aggregates all of that over every table given instead of reporting one table at a time, which is how a figure over a corpus is taken: `python3 scripts/table_ui_probe.py --summary $(find build/corpus/store/sha256 -name '*.CT')`. |
| `ct_scan_survey.py` | **When what a table actually scans for, or whether a game's program still holds it, has to come from real files** rather than from what the Auto Assembler manual permits. `--tables` walks a directory of tables through the production parser and reports how many scans it read, how many scripts declare none, the shortest, median and longest pattern, how many have no literal first byte, which of Cheat Engine's three scanners each is looked for with, how many symbols stand for more than one pattern and in how many tables, and every line it refused with the reason and an example. `--table` and `--executable` runs the check the panel runs and prints which patterns the program holds, which it does not, which could not be checked and why, which symbols the table uses for more than one pattern, and what each run cost; `--repeat <n>` gives the spread. `--table <t> --repair <scan>` produces the repair that drops that scan, runs both of its proofs over the result and reports what it costs - how many blocks and lines went, how many bytes, and which cheats lost the address they were reached by - without storing anything; repeat `--repair` for several scans. `--tables <dir> --repair-coverage` does that for every scan of every table in a directory and counts what survived both proofs: how many scans are repairable in total and by directive, how many tables have at least one and how many are repairable entirely, and how many of those a repair can actually be offered for, which is the subset whose directive names the file the pattern is looked for in. It is the answer to how much of a corpus this feature reaches, and it runs the transform once per scan, so it is the slowest mode here. `--table <t> --flags` answers the other question a table asks of this project: how many of its records its own scripts switch on by themselves, how many of those the hook reader established as safe to write off, and the name of every one it did not, which is the list of cheats CE Decky leaves running when it starts a script for something else. It reads the record's own answer through the production inspector, so it is what the product acts on rather than a second opinion about it; `--tables <dir> --flags` gives the same counts over a corpus, with how many tables switch anything on at all and how many have no flag the reader had to refuse. A count stated anywhere about a table's flags comes from here, because a number produced by hand is one nobody can reproduce. `--tables <dir> --scripts` answers what Configure cheats lists as a script: every record another record sits inside, by the same rule as `enclosingControlIds`, sorted by whether another such record is above it and whether a script is anywhere inside it, with the kind of record and examples of each, and how many records three hiding rules would hide (every one, the outermost only, and the rule Configure cheats uses, a script with another script inside it); and every script it lists as a cheat, holding records but no script, is given a role by the production reader `ct_machinery.py`, counted in `values_only_scripts_by_role` and `tables_with_role` with examples of each and shown beside the record by `--table <t> --scripts`: `pointer_capture`, a hook that changes nothing the game runs whatever its own memory holds, `idle_at_start`, one that changes nothing until a record inside it writes that memory, which together are what the panel's **Scripts** puts away (`inert_alone`), and `cheat`, counted in `cheat_reasons` by the first reason the reader gave, with examples, which is where a corpus shows what the reader is missing. `--table <t> --scripts` lists one table's. Wherever `--table` takes a file, `--table-sha <prefix>` takes a table from the plugin's own store by the first eight or more hexadecimal characters of its SHA-256, refuses a prefix that names no table or several, and reads it only after `TableStore.verified_blob` has checked it; the store is `--store <dir>`, or else the one under `user_home` from the install authority. Read-only: no table is stored, no game is started, and the program is opened through the same bounded reader the product uses. It has no platform requirement and runs anywhere, so a timing it prints is that machine's and is reported with the machine and the file's size beside it. `python3 scripts/ct_scan_survey.py --tables build/corpus/store/sha256`. `--tables <dir> --parameters --json` reports script-owned numeric candidates, direct-read contexts and actual synthetic startup plans with a record off/on and its enclosing scripts and declared switches on; this is inspection, never parameter classification or permission to write. `--tables <dir> --startup-plans --json` runs the production startup planner over every table for each of five synthetic profile shapes (everything on; scripts on with every other record holding a read-back, or remembered off; and both with a value typed for each), and `--baseline <rev>` compares them with the plans of another revision, which it checks out into a temporary worktree, asks with this same script, runs beside this tree's pass and removes: per shape, how many tables planned the same, how many moved, and which kinds of action each side has that the other does not. Both modes print each table to stderr as it is read, because a corpus with a few very large tables spends most of a run on them. `--include-installed` adds the store under `user_home` from installation authority to either mode, deduplicating exact SHAs; `--table <t> --parameters` or `--startup-plans` inspects one file. `--inspection` reads everything the inspector says about each table as a digest per field, a record's own as `control.<field>`, and is the one to run with `--baseline` after a parser change that is meant to move nothing: the other modes each read one side of an inspection. `--baseline <rev>` asks every corpus mode besides `--startup-plans` of another revision the same way, and reports every figure about the corpus that moved and, where the answer has a row per table, how many tables' rows moved, in which fields and which tables, a field only one of the two revisions has counting as moved wherever there is one: `python3 scripts/ct_scan_survey.py --tables build/corpus --dropdowns --baseline HEAD`. `--tables <dir> --dropdowns` counts what Configure cheats draws for every value record through the production inspector: how many are switches, in `switches_by` by what made each one (`list`, `link`, `bit`, `code`, `name`) and in how many tables, how many of those a script allocates and how many of them are safe to write off, how many lists are read-only, hold a single entry or also take a typed value, how many links to another record's list resolved, and how many records are left a bare field, deduplicated by SHA and taking `--include-installed` the same way; `--table <t> --dropdowns` counts one file. These static checks execute no table code and prove no live game compatibility. |
| `pe_version_survey.py` | **When a bound in the version reader has to be chosen from what executables actually do** rather than from what the PE format permits. Walk one or more directories of `.exe` through the production reader and report, per file, the declared version, the size of the whole resource section, how far into it the resource directories reached and how many spans the read cost, with the largest of each in the summary. Read-only and executes nothing: headers and resources are parsed, never mapped or run. It has no platform requirement and runs anywhere, so the report names the host it ran on, and roots are given with `--root` rather than guessed. `python3 scripts/pe_version_survey.py --root <games directory>` |
| `executable_digest_bench.py` | **When a bound on reading a game's executable for the compatibility fallback has to be chosen, or a status read is suspected of waiting on one.** `python3 scripts/executable_digest_bench.py <executable> [--samples N] [--pid PID ...]` reads one exact executable through the production `sha256_regular_file` and reports, as JSON with the host and plugin version, the first read apart from the repeated ones (it is the first read in this run, never a cold one: nothing is dropped from the page cache), the repeated reads' wall and CPU spread and throughput, what a cached status check costs per call, what a lookup costs while the worker is certainly reading and how long the worker takes to leave after `close()`, and with `--pid` what proving those running processes map this exact file costs, uncached and cached. Read-only and executes nothing; `--pid` needs Linux `/proc`. |
| `provider_probe.py` | **When a source stops answering and it has to be said whether that is the route, its challenge, or us.** Print bounded live route/challenge fingerprints or run one isolated provider download/SHA diagnostic. `--fearless-pace --pages <n> --interval <s>` answers how the FearLess listing meets requests at one interval: it reads the first pages of the listing, at most 8 and from 1 to 60 seconds apart, one at a time through the production transport with no retry, prints each page's status, latency, offset in time, any `Retry-After`, and the newest and oldest last post among its topics, which bounds how far the index's anchored refresh reads, as JSON, and stops at the first answer that is not a page, exiting 1. It is a request to a live provider on the device's own address, so it is run only with the maintainer's agreement, one sample at a time, and never in a loop; a figure from it names the device, the time and the interval. |
| `provider_corpus_survey.py` | **When a trust or parser decision needs to be ranked by what real tables actually do** rather than by what the format permits. Sample real tables across forum age and report what they contain, so the hazards a table's content can present are ranked by how often tables actually present them. Additive, content-addressed and resumable; reads the plugin's provider index from a copy and imports into a scratch store. Takes the exact `DECKY_USER_HOME` as `--user-home`, or the index path itself, and refuses rather than guessing one. `--strata fresh,recent` samples only the named forum-age strata, and a topic whose title is already chosen or already in the corpus is skipped, so one game counts once. `--engines` fetches nothing and reports, per stratum, how many distinct stored tables name the Unreal object system, its 4.23+ name pool, an Unreal module or title, Unity Mono or Unity IL2CPP: the coverage of a detector that checks addresses through one engine's layout. A mark is a name in the table's text, so each count is an upper bound on the tables reached through that layout. `python3 scripts/provider_corpus_survey.py --engines`. `--formats` fetches nothing and reports, per stratum and through the production inspector, the `CheatEngineTableVersion` each table declares and how many carry a signature. `--retry-skipped '<reason>'` samples nothing and fetches again every topic whose rows were all skipped for a reason starting with that text, such as `'unsupported .rar'` from before the survey opened `.rar`, replacing those rows in `tables.jsonl`; a run cut short replaces only the topics it reached. |
| `provider_search_survey.py` | **When the question is coverage: how many of this library's games any source can actually serve.** Run production search across the installed library from a copied cache and report per-game usable results without changing plugin state. Takes the exact `DECKY_USER_HOME` as `--user-home`, or the userdata and cache paths themselves, and refuses rather than guessing one. |

### Measurement

What `AGENTS.md` requires of a recorded number, and why.

A measurement is recorded only once the tool that produced it is a tracked helper under `scripts/`, with its command in the table above. The preservation rules cannot save a harness that was never committed: one written in a scratch directory on the device disappears with that directory, and the number it produced outlives it as a figure nobody can reproduce, challenge or repeat on second hardware. That has happened here once, and re-deriving the harness cost more than writing it as a helper would have.

One report is a reading; a measurement is two of them with one thing changed. One sample bounds a quantity from one side only, so say which side. A single transfer or download measures a floor and never a ceiling, because the far end, the route and the one connection each cap it on their own: a figure from one of them names what the path is at least capable of and settles nothing about what limits it. A number is recorded with the hardware, the software identity, the method, the window and the spread.

What the gate costs is read off its own result line, which ends with the wall clock from the moment `qa.py` started and the part of it spent in stages, `in <wall>s, <stages>s of it in stages`, and from `wall_seconds` and `stage_seconds` in `qa-summary.json`. Name both and whether anything was reused: a run that reused a stage is not a measurement of that stage. `scripts/qa_durations.py` is what says where inside a suite the time went.

### Measuring what a session costs

The shape that produced the figures in `docs/FIELD_NOTES.md`, and the shape to repeat:

- hold one scene still, keep the quick access panel closed throughout, and take three 90-second windows: unattached, attached, unattached. The two unattached windows are what says whether a difference is real, because an effect smaller than the baseline's own movement is not yet a result;
- pass the same identity flags to every window being compared. A run read with `--appid` and one read without group their processes differently, and the difference between them is then partly the flags;
- read the backend's repeating-path counters from the same windows. They are what makes a figure for the whole process attributable to one loop, and the probe takes them on each side of its own window rather than inside it, reporting how far outside each end they sit;
- for per-call figures under a live game, `target_primitive_bench.py` in the same session. Cadence arithmetic from it and the counters agreeing to within a few percent is two instruments confirming each other rather than one checked against itself.

Two things the counters must never lose, because they are what makes the reading trustworthy: nothing is logged per call, since a line per invocation adds work at exactly the rate being measured, and the snapshot increments nothing, so reading the counters never becomes one of the counts.

What the compositor's statistics pipe cannot answer, so that no device session is planned around it:

- **Frame pacing.** It reports a rate and nothing about the distribution behind it, so a session that causes hitches without moving the mean cannot be seen at all. Anything that shows frame times, such as MangoHud's own logging, needs per-game launch options, which changes how the game starts and therefore what is being measured. Unexamined, and worth desk time before it is worth a device session.
- **The pipe's full vocabulary.** Only `fps=` and `focus=` have ever been observed, and the pipe is silent whenever nothing is compositing, so the complete set can only be enumerated with a game running. A line naming the application's own rate rather than the composited one would remove the power-limit workaround entirely.
- **RAPL.** `/sys/class/powercap/intel-rapl:0/energy_uj` is denied to a normal user on these devices; package power comes from hwmon instead.

A successful purpose-built result does not need a second hand-written probe.

`target_decky_env_probe.py` reads the live plugin process and may answer `"state": "missing"` even while it is running, because SteamOS may deny a sibling process access to `/proc/<pid>/environ`. It remains useful when all allowlisted Decky paths are needed, but installation authority comes from the authenticated helper instead:

```bash
python3 scripts/target_plugin_install.py authority
```

The command first requires one enabled exact-name plugin in Decky's inventory and the same version from its backend, then validates the backend's own `plugin_dir` against its regular `plugin.json` and `package.json`. A build installed before that field existed may bootstrap once from the backend's exact `settings_dir` through Decky's documented `DECKY_HOME/settings` and `DECKY_HOME/plugins` relation, under the same checks. Every successful install also writes a bounded record under `$XDG_STATE_HOME/ce-decky-development/target-installs/`, or the standard per-user XDG state fallback, so repository cleaning cannot remove it. That record is used only when live Decky is unavailable; a live disagreement fails closed. Treat any combined failure as a blocker and never scan older sessions. The answer also carries `bundle_sha256`, the digest of `dist/index.js` as it is installed, which is what says whether the device is running the build in the working tree: a development version is rebuilt and reinstalled many times without moving, so the root and the version cannot separate two of them. Compare it against the working tree's own `dist/index.js` instead of reaching into Decky's directory for a digest by hand. A bundle that cannot be read reports `null` and leaves the rest of the answer standing.

### Plugin data on the device

The plugin owns one tree, rooted at `<DECKY_USER_HOME>/.cheat-engine-decky/`. Read it directly only for diagnosis, never as a production path, and never hard-code the home: `DECKY_USER_HOME` is the authority and `py_modules/ce_decky/paths.py` is where the tree is defined.

| Path | Holds |
|---|---|
| `state/` | durable records: `profiles.json`, `blocked_tables.json`, provider source selection |
| `cache/` | provider indexes and sitemaps, `provider-results.json` for the last search, provider diagnostics |
| `tables/sha256/<first two hex>/<digest>/table.CT` | imported table bytes, addressed by content |
| `tables/metadata/` | one record per imported table |
| `ce/` | the plugin-owned private Cheat Engine copy |
| `tmp/` | staging for downloads and archive extraction |

Decky owns the rest: `<DECKY_USER_HOME>/homebrew/plugins/CE-Decky` is the installed plugin, `homebrew/settings/CE-Decky/` its Decky-side config, and `homebrew/logs/CE-Decky/` the backend logs, which rotate on every reload.

### A search that was slow, or came back with nothing

Four reads, in this order, and the second is the one that answers it:

1. `homebrew/logs/CE-Decky/` for `operation.completed duration_ms name=search_tables`, which is how long the whole search took, and for the `catalog.search_completed` line beside it, which carries the per-source result counts and the state of the FearLess index. Neither says which source spent the time.
2. `~/.cheat-engine-decky/cache/providers.json` for `last_latency_ms` per provider. This is the attribution: one search measured at 44.9 seconds was 44.8 of Playground against 2.4 of FearLess, and nothing in the log says that. `state`, `last_error` and `cooldown_until_epoch_s` are beside it, so a source that answered nothing because it is in cooldown is distinguishable here from one that had nothing to give.
3. The modification times of the cache files in the same directory, for where inside a source the time went: `playground-sitemap.json` written 37 seconds into that search is the site index being fetched rather than anything about the game.
4. `catalog.provider_failed` and `catalog.provider_partially_available` for a source that stopped, with its own reason. A source reported as `n/a` on the results line with rows still on screen is a partial answer, not an empty one.

A search's own `search=` id is a hash rather than the query: the query is never logged. Correlate by time.

After the package probe and release QA cover an unchanged artifact, install it with exact authorities. The release run prints both of them on its own summary, as `package:` and `sha256:`, which is where they are taken from:

```bash
python3 scripts/target_plugin_install.py install artifacts/CE-Decky-v<version>.zip \
  --sha256 '<exact-package-sha256>' \
  --replace
```

It prints one line: the installed version, the package identity, the files verified, the webhelper replacement, whether a Steam app was running while it happened, the most Decky's loader grew across the install (`loader +NM at most`, or `loader memory unobserved` where no single `Decky Loader` process could be read), and what the install cost in seconds. That last figure is what to size the command's `timeout` from on a host whose cost is not yet known, and it is the source for the install row in `docs/FIELD_NOTES.md` **Measurements**. Pass `--json` for the whole verified report, which is what to read when something failed; it carries the same number as `elapsed_s`.

The SHA is mandatory; the helper resolves the root through the same authority path as its read-only command. `--plugin-root` remains an explicit override for an exact root already established in the current run, never a discovery guess. Omit `--replace` only when that exact root is proven absent. The harness waits for Decky's confirmation RPC, verifies the installed tree and backend identity, waits until the process running the plugin is the one Decky will keep, and only then restarts Steam webhelper so the exact frontend is imported. That reply is what says so; when it never arrives, because Decky closed the install socket after accepting the confirmation, the helper instead waits out longer than the whole life of a generation about to be replaced, since the premature load satisfies every other check it makes. That wait is not politeness: one install of an already installed plugin loads it twice, and a reload requested between the two loads leaves a second CE Decky in the panel. `docs/FIELD_NOTES.md` carries the exact Decky behaviour and the run it was read from. It then reads the panel's own record for what the reloaded frontend ended up holding, which is the only observation that tells one panel row from two: one row, two rows and none leave the same files, the same loader inventory and the same backend. The number is mounts with no dismount against them and never a count of imports, because Decky's `importPlugin` removes the plugin's row before appending its replacement and dismounts it as it goes, so an ordinary re-import is two imports and one row. The boundary it reads from is two things taken just before the reload is requested, and neither is a moment on anybody's clock: where the record ended, and which frontend generations had already written to it. The file outlives the renderer, so a clock corrected backwards would otherwise hand the previous frontend's rows to this reload; and the frontend being replaced is alive at that point, flushes on a five second timer and is told by Decky's last load to import the bundle again, so where the file ends cannot reject what it writes afterwards. Each record names the renderer that produced it, and a renderer already in the record is one this reload is replacing. A frontend that has written nothing yet is in no record, which is what a first install and a reinstall after a removal both look like, so each mount also says when its renderer started. That is what places a row whose renderer the record has never seen, against the moment the reload was asked for: started after it, this reload created it; started before it, it was already there. Both are fixed moments, so the same row reads the same way on every pass over the file, which an age compared against a growing wait does not. A record that says neither is counted and left out of the total, which makes the answer `panel cardinality unverified` rather than a count that might be somebody else's. Exactly one row and nothing unpairable is the quiet case and says nothing. Every other answer is on the summary line, because each is a different thing to do next: `panel lists it N times over one backend` is the duplicate, which one webhelper reload with no install beside it clears; `panel holds no CE Decky row` means the frontend imported the plugin and kept none of it, so the install is real and the row is not; `panel cardinality unverified` means the record cannot answer the question, either because a mount carries no row id or because the file was replaced under the boundary; and `panel import unobserved` means nothing was recorded in time and the panel was not checked. None of the four fails the command, because the files, the inventory and the backend are proven before any of it is read. It does not replace human controller/QAM assertions.

The loader is read before every request the install makes of it, through `py_modules/ce_decky/loader_memory.py`, which the plugin's own updater uses too. One that has exited, or has grown by two GiB since the install began, ends the command at once with the phase it was seen in: nothing more is asked of that loader, no webhelper restart is requested, and the report says it is an incident. That is not a failed install to try again. Take `scripts/target_incident_capture.py` first, read the loader with `scripts/target_memory_watch.py`, and leave recovery to the maintainer: `docs/FIELD_NOTES.md` records the Decky behaviour this stops on and why a restart of the service alone does not end the processes it left. Installing on a Decky that carries that behaviour, which is every release read for it so far, goes on as before, because the helper is what watches for it. Webhelper replacement can close Decky UI or displace a game; announce it and do not attempt Steam-URI focus repair.

Correlate state without grepping private files:

```bash
python3 scripts/target_state_probe.py --device-check
python3 scripts/target_state_probe.py --appid '<exact-AppID>'
python3 scripts/target_state_probe.py --appid '<exact-AppID>' --startup-plan
python3 scripts/target_state_probe.py --startup-plan --baseline HEAD
```

Read what the running Cheat Engine answers for exact records, which is the only place a live value or `??` exists:

```bash
python3 scripts/target_runtime_query.py --appid '<exact-AppID>' --record 51 --record 52
```

Start the game a check needs, and end it afterwards, without a pattern kill:

```bash
python3 scripts/target_game_launch.py launch --appid '<exact-AppID>'    # waits until Steam declares it running
python3 scripts/target_game_launch.py launch --appid '<exact-AppID>' --wait-target   # and until its target process is up
python3 scripts/target_game_launch.py stop --appid '<exact-AppID>'      # after Stop CE on the panel
```

`pkill -f <executable>` is the shape this replaces, and it matched the shell running it as well as the game. A `launch` whose game is not declared within `--wait-seconds` exits 1 and says so; a refusal exits 2 with the reason.

Without `--home` and `--settings-dir` it takes both from the resolver `target_plugin_install.py authority` uses, the live backend first and the verified install record after it, and `paths_from` says which answered; either flag given wins over it. With `--appid` the profile also lists each remembered record's `record_id`, `active` and `value`, the pinned record IDs, the values typed in Configure cheats (`configured_values`) and the explicit `startup` list, which is the whole selection a restore has to put back. `--startup-plan` adds `startup_plan`: every action Auto-load would carry, in the order it runs them, with the record's place in the table as its label, and `left_on`, the defaults a script it starts brings that cannot be proven safe to write off. It is built by `effective_startup_plan` and `startup_left_on` from the stored table, as if Auto-load were on, which is the question `validate_effective_startup_plan` answers with a count; `autoload_enabled` says whether it is. Read only: the table is read from the content store and parsed, and nothing about it is recorded. Without `--appid`, `--startup-plan` adds `startup_plans`, the same plan for every profile by AppID. `--baseline <rev>` with it asks the planner and inspector of another revision about the same state, from a temporary worktree given the same exact home and settings directory, and reports instead whether every game's plan is `same`, or which actions it lost and gained, whether the same actions were `reordered`, and its `action_count`, error and `left_on` where they moved; it is the check that a change to either one leaves this device's selections planned as they were, before the install that would carry it.

The state probe emits allowlisted identities and managed-installer PID/PGID presence. It excludes launch-option contents, table payloads, credentials, provider temporary URLs, and installer environment markers, and does not mutate recovery state. It cannot report in-memory installer history; correlate that only from production QAM and the ignored Decky log. `connected=true` requires the exact current identity and a fresh heartbeat.

It also reports `provider_caches`, which is what a question about search answers from: every provider cache on the device by size and age, and the FearLess listing by shape - how many of its pages are indexed of how many, the age of the oldest and newest of them, how many are still due a refresh, and whether the background pass is armed, which it is only for a day after Search was last used. None of the listing's own topics are emitted. That last answer is taken from both of the places the plugin records it, the index itself and `cache/fearless-search.json` beside it, under the same validity rule and the same newer-of-the-two rule the plugin loads by, down to refusing a moment that is not a finite positive number or is further into the future than a page stays fresh and reporting it as `searched_rejected` rather than as no moment at all: the small file is the one a search writes as it happens, while the index cache carries the same value only when a crawl next writes it, so a report that read only the index would answer with a moment the plugin no longer believes. Reach for this rather than reading `cache/fearless-index.json` by hand: the same numbers without the bounds, and a figure read that way is not one this project may record.

Read what the backend did, without selecting the file by hand:

```bash
python3 scripts/target_plugin_log.py --lines 200 --grep 'fearless|session'
python3 scripts/target_plugin_log.py --plugin-root '<exact-plugin-root>' --lines 200
```

The first form is the ordinary one: the root comes from the install this
project's own installer recorded, which is the same answer
`target_plugin_install.py authority` prints. Name it only where this device
holds an installation that installer did not make.

`--files N` reads the N newest files and prints them oldest first, for a
question that spans a reload. `--json` returns the whole report, including how
many log files the directory holds: an install rotates the set, and a question
about a session before one is a question about a file that is no longer there.

When it is, ask the journal instead, which keeps the same records across the
reload, the webhelper restart and the reboot:

```bash
python3 scripts/target_plugin_log.py --journal --since=-2h --lines 400
```

The `=` is required rather than stylistic: `journalctl` windows start with a
`-`, and argparse reads a separate `-2h` as an option rather than as this
option's value.

Only this plugin's own records come back, plus the loader lines that say the
renderer or the plugin host restarted. Every Decky plugin logs under the same
identifier and a support bundle is attached to public issues, so the filter is
a privacy property rather than a convenience, and it is the same filter the
bundle uses: what is printed here is what a bug report would carry.

Read what the panel did, from the copy that outlives its renderer:

```bash
python3 scripts/target_plugin_log.py --frontend
```

The first line is the one to read. A panel that closed normally ends on
`panel.dismounted`; a panel that was killed while wedged ends on whatever it was
doing, and a new `session` value after it is a renderer that was replaced. This
is the record that answers a frozen panel at all: the panel's live ring buffer
lives in that renderer, and restarting Steam's webhelper to recover the UI
destroys it, which is why a bundle collected after a recovery reports
`frontend_entries=0`.

### Capturing an incident

When the maintainer asks for reported behaviour to be reproduced or checked on
the device, everything goes into one directory before anything is recovered,
and one command writes all of it:

```bash
python3 scripts/target_incident_capture.py '<symptom in the user'"'"'s words>'
```

It creates `build/incidents/<symptom>-<UTC yyyymmddThhmm>/` and runs the
helpers in the table below in that order, each bounded, recording in `notes.md`
when each ran and what it answered; a step that fails is written down and the
rest still run. Its support bundle is the backend's own `create_support_bundle`,
the call the Advanced button makes, so it does not need the UI that a wedge has
taken away. Run it first, then add to `notes.md` what led to the symptom and
every recovery step taken after it.

Capture first, recover second. Restarting the webhelper, reloading the plugin
and installing a package each destroy a record that existed only while the
symptom was live, and they are also the three things that make the device
usable again, so the temptation to reach for them first is exactly the problem.

What the directory holds:

| Part | How |
|---|---|
| The support bundle | `target_plugin_rpc.py create_support_bundle '[[], 0]'`, which is what the Advanced button calls, then copy the archive it names in. This is the one that has to be there: a released bug report is that archive and a sentence |
| What the screen showed | `target_screenshot.py --region full --prefix '<symptom>'`, before any mutation |
| Whether the UI still runs JavaScript | `target_ui_freeze_probe.py`, once |
| What the webhelper threads are doing, when that probe gets no answer | `target_webhelper_threads.py --json --out <dir>/threads.json` |
| What the backend did | `target_plugin_log.py --journal --since=-1h --json`, which survives the install that follows |
| What the panel did | `target_plugin_log.py --frontend --json` |
| What a self-update did | `target_plugin_log.py --updater --json` |
| What was done, and in what order | A short `notes.md`. A capture nobody can sequence is a pile of files |

`build/` is ignored, so the directory is local and never committed. That is
deliberate: it may hold device paths, game names and this machine's host name,
which a public archive would not. What turns out to be durable is moved into
`docs/FIELD_NOTES.md` as a conclusion, and the directory is not a substitute for
doing that - nobody reads someone else's `build/`.

Name the directory for the symptom in the user's terms rather than for the
suspected cause: `panel-close-20260912T0127` stayed correct while every theory
about what caused it was replaced.

Capture what the user sees with Gamescope itself:

```bash
python3 scripts/target_screenshot.py --region qam --prefix '<symptom-or-workflow>'
python3 scripts/target_screenshot.py --region center --prefix '<modal-name>'
python3 scripts/target_screenshot.py --remote '<user>@<target>' --prefix '<symptom-or-workflow>'
```

A capture is named after the machine it came from, then the label above, then the timestamp and region, and lands in
`~/Pictures/Screenshots` unless `--output-dir` says otherwise. The machine comes from Valve's own DMI product name, read on
whichever end actually took the frame, so one directory holding a handheld's screens and a television's reads as one set and no
network address is written into a filename. `--remote` needs nothing on the device but an SSH key and its own Python: only the
capture runs there, and the cropping, scaling and tile cutting stay on this machine, so no mirrored checkout is involved.

The default uses Gamescope's composited-frame request so Steam, Decky, and the running game are visible together. `gamescopectl screenshot`, exposed as `--base-plane`, contains only the game plane and cannot answer overlay questions. The helper resolves `DISPLAY` from the Steam user's published `gamescope-environment`, downsizes and JPEG-encodes the result, and accepts `--output-dir` rather than requiring a maintainer-specific path. Use `--region full` only for whole-screen context. Reach the screen first with `target_panel_read.py --reopen --press <name>`, then capture; that helper presses any control this plugin draws and names every press it made, which is what has to be repeated in the report, and a running game or Steam's own interface still needs the maintainer. Captures are temporary evidence, not a release archive.

The published screenshots in `docs/assets/screenshots/` are cut by the same helper, and are the one result it keeps losslessly at the frame's own scale:

```bash
python3 scripts/target_screenshot.py --tile panel --shape qam
python3 scripts/target_screenshot.py --tile consent --shape modal
python3 scripts/target_screenshot.py --tile advanced --shape modal --trim-bottom 275
```

Two tracked assets are generated rather than hand-edited, and both regenerate from their own tracked master rather than from whatever is on a device:

| Tool | When to reach for it, and what it then guarantees |
|---|---|
| `build_screenshot_collage.py` | **When the tiles above have changed and the README strip has to follow.** It composes the strip from the tiles in `docs/assets/screenshots/`, which are the durable part; the strip is derived and is never edited on its own. |
| `build_mascot_asset.py` | **When the panel mascot changes.** The Decky bundle has no asset pipeline, so the mascot travels as a data URI compiled into `dist/index.js`; this regenerates it from the tracked master artwork instead of anybody pasting base64. |

A tile's width is Steam's own geometry rather than a measurement: Game Mode lays out in a fixed 1280 px logical grid, so the quick access panel is the right-hand 256 logical px with its border and a modal sheet is 460 logical px centred, and every modal tile is therefore the same width. Only the height is measured, by finding where the window starts and ends inside those columns: the panel against its own surface colour, since it is as tall as the screen whether it is full or empty, and a sheet by the wide unbroken run of surface colour its top and bottom edges are, which is what makes the cut independent of how bright the game behind it is. Steam's button-hint bar is kept out of that search. Each tile is then padded with an equal margin of the surface colour, so it has air around the window when it is published on its own and `scripts/build_screenshot_collage.py` only has to close that margin off with an edge.

A capture corroborates; it does not prove a sequence. Controller focus traversal, scroll-follow, the OSK returning focus, and any interaction that is only true while it happens cannot be established from a still frame, and no coding agent here can drive Game Mode to produce one: those observations belong to a person at the device. Ask the human to open each screen, capture, and look at the result before the next one; `--keep-png` saves the whole frame so `--source` can recut a tile without the device, and `--trim-bottom` takes a screen that continues into content a published tile must not carry, which is why `advanced` stops above this device's prefix paths. Check every tile for personal paths, account or machine names, and library contents before committing it.

Provider ranking or identity changes require the whole-library survey, not a one-game sample. Compare per-game usable-result counts with the latest valid baseline and investigate every loss. `provider_probe.py --routes` only proves the diagnostic completed; zero exit does not mean every provider route was direct. `--playground-api` is one isolated mutable production check, not CI evidence.
