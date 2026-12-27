# Development

## Run it locally

```bash
corepack enable              # once per Node.js install: puts the Yarn 1 version from package.json on PATH
corepack yarn install        # install dependencies from yarn.lock (~2–3 min the first time)
npm run whiteboard:dev:server   # API + socket.io on :3002, data in whiteboard-server/data
npm run whiteboard:dev:app      # Vite on http://localhost:3003 (proxies /api and /socket.io)
```

Node.js 20+ is required (`pdfjs-dist` needs it; tested up to Node 24). The repo is a Yarn 1 workspace with a `yarn.lock` from upstream Excalidraw, but every script can be run with `npm run <script>` — the scripts call `yarn` internally, which is why `corepack enable` is needed. **Don't run `npm install`**: there is no `package-lock.json`, so npm would ignore `yarn.lock` and resolve different versions.

The first start creates the admin account; set `ADMIN_PASSWORD=…` (or read the generated password from the server output).

Production-like run: `npm run whiteboard:build`, then `DATA_DIR=/tmp/wb ADMIN_PASSWORD=… npm run whiteboard:start` (serves the built app on :3002). Check it with `curl http://localhost:3002/api/health` → `{"ok":true}`.

**Port 3002 taken?** Run the server on another port and point the dev app at it:

```bash
PORT=3005 ADMIN_PASSWORD=… npm run whiteboard:dev:server
VITE_APP_WHITEBOARD_SERVER=http://localhost:3005 npm run whiteboard:dev:app
```

## Tests

| What | Command | Notes |
| --- | --- | --- |
| Server unit + integration | `npx vitest run whiteboard-server` | `server.test.ts` starts a real server (random port, temp data dir) and real socket.io clients: login lockout, warnings, unlock and sign-in logs, passwords shown to admins, sync, cursors per page, page permissions, lock/resync, presenter, kicking, persistence across restarts, images, guest links |
| Type checks | `npm run test:typecheck` | root `tsc` covers `packages/` and `whiteboard-app/`; `tsc -p whiteboard-server` covers the server (Node types) |
| Lint / format | `npm run test:code`, `npm run test:other` | eslint must report 0 warnings |
| Browser smoke test | `npm run whiteboard:e2e -- <url> <admin> <password>` | `whiteboard-app/e2e/smoke.mjs`: two browsers + a guest, checks sync, pages, templates, PDF import, presenter ("Follow me"), lock, embed, offline edits. Needs Playwright's Chromium (`npx playwright install chromium`) or `CHROMIUM_PATH=/path/to/chrome` |
| Tablet (pen, fingers, palm) | `npm run whiteboard:e2e:tablet -- <url> <admin> <password>` | `whiteboard-app/e2e/tablet.mjs`: an iPad-sized touch browser gets pen input (`Input.dispatchMouseEvent` with `pointerType: "pen"`) and finger touches (`Input.dispatchTouchEvent`) through the DevTools protocol — pen draws and turns pen mode on, a palm during a stroke changes nothing, a hand put down before writing doesn't move the page (or the page goes back when the pen comes near), fingers pan/pinch without drawing or selecting, fingers draw with pen mode off, pen mode survives a reload, a hovering pen turns it on, the pen bar and highlighter, two/three-finger taps undo/redo, long press (pen and finger) opens the menu, the screen wake lock, and that every button is on screen at seven tablet sizes (portrait and landscape). Unit tests: `tabletInput.test.ts`, `packages/excalidraw/tests/freedrawPenSamples.test.tsx` |
| Sharing the view | `npm run whiteboard:e2e:view -- <url> <admin> <password>` | `whiteboard-app/e2e/view.mjs`: the admin on a laptop-sized screen, a member on a portrait tablet (with touch), moving the view like people do (wheel, Ctrl+wheel, one finger in pen mode, pinch with and without pen mode) through each mode of the _View_ menu: on their own, together (both directions, zoom, no drift when taking turns, both at once, writing at the top and bottom of the tablet where the laptop doesn't reach, a hand resting on the tablet while the admin scrolls, page turns, reopening the paper, people who can't draw), looking around and back, where others look, same page, follow me (also after a dropped connection) and back, a page turn while someone types, _Bring everyone here_ while someone writes. Unit tests: `viewSync.test.ts` (view math, no drift, writing outside the shared area, ordering) |
| Latency benchmark | `node whiteboard-app/e2e/latency.mjs <url> <admin> <password> [--slow] [--points=150] [--elements=800] [--cpu=4] [--no-live-strokes]` | two browsers: one draws a stroke and drops a 735 KB screenshot, the other records, frame by frame, when points and the image are there to paint. Prints delay per point (and where it goes), cursor updates, WebSocket bytes, image preview/full times. `--slow` adds a throttling proxy (50 ms each way, 1.5 / 6 Mbit/s) — Chrome's network throttling doesn't affect WebSockets; `--elements` fills the page with notes first and `--cpu` slows both CPUs (a tablet) — that's where per-update work shows; `--no-live-strokes` compares with the old path. Run it against a production build (`npm run whiteboard:build`): the dev server is much slower |
| Whole repo | `npm run test:update` | ~2700 tests, takes several minutes |

### Debug handle

With `localStorage.setItem("whiteboard-debug", "1")` the editor exposes `window.__whiteboard = { session, excalidrawAPI }` — the smoke test uses it to read state (`session.getState()`, `excalidrawAPI.getSceneElements()`, `session.liveStrokes.all()` for others' strokes still being drawn).

`localStorage.setItem("whiteboard-live-strokes", "off")` makes this browser put others' strokes into the page with every update, as before `liveStrokes.ts` (for comparisons).

**Profiling a slow device**: Chrome's DevTools protocol can slow the CPU (`Emulation.setCPUThrottlingRate`) and sample the main thread (`Profiler.start` / `Profiler.stop`); build the app with `vite build --minify false` to get readable function names.

## Gotchas (learned the hard way)

- **`api.setViewport()` cancels following.** Excalidraw treats it as the user taking over the view and emits an UNFOLLOW intent. Inside the session, move the viewport with `updateScene({ appState: zoomToFitBounds(…).appState })`.
- **Undo history** must be cleared on page switch (`api.history.clear()`), otherwise undo would apply deltas to elements of another page.
- **Remote updates** must set `lastSceneVersion` before `updateScene`, or the change is echoed back.
- **Browser tests drawing near the left edge** hit the shape properties panel (it appears when a tool is selected) — draw at x ≥ 300.
- **`pkill -f vite` also kills `vitest`.** Use precise patterns.
- **An error in an async request or socket handler isn't caught by anyone** — it used to end the whole server (`GET //`, which scanners send, isn't a valid URL). Requests with odd URLs now get a 400, and `index.ts` logs unhandled rejections instead of exiting; still, don't trust the type of anything a client sends.
- **Everything tied to a socket is gone after a reconnect** (whom we follow, presenting, where we look): say it again in `PaperSession.onRejoin`. Messages sent while disconnected arrive before `paper:join` and are dropped by the server.
- **Socket handlers must stay synchronous** (`getContext` uses the loaded paper map) to keep message order; don't add `await` before applying updates.
- **Dev mode is stricter**: Excalidraw validates fractional indices and throws in development; run the smoke test against the dev server too after touching element handling.
- **WSL2 with `networkingMode=Mirrored`** shares ports with Windows: `EADDRINUSE :3002` while nothing in WSL listens (and `curl` gets an empty reply) means a Windows program holds the port — use `PORT=…` (see "Port 3002 taken?"). Docker is only available in WSL once Docker Desktop's WSL integration is turned on for the distro.
- **Docker builds in sandboxes with a TLS-intercepting proxy** fail at `yarn install` (self-signed certificate). That's the environment, not the Dockerfile; build with the proxy CA mounted as a secret only for testing.
- The server serves `index.html` with `X-Frame-Options: SAMEORIGIN` except under `/embed/`, which uses `frame-ancestors $EMBED_ALLOWED_ORIGINS`.
- **Double-click / Enter on an image starts cropping** in Excalidraw. Formulas are detected in `onChange` (`appState.croppingElementId`), cropping is cancelled and the math editor opens instead.
- **Partial text colors while editing** are drawn by `.excalidraw-wysiwyg-colors` behind the textarea; its layout must match the textarea exactly (styles are copied in `updateColorLayer`).
- **Browser tests on a reused paper** can read leftovers from earlier runs (same text, same place) — create a fresh paper per test.
- **Chrome's network throttling (CDP / DevTools) doesn't slow down WebSockets.** `latency.mjs --slow` uses its own TCP proxy instead.
- **`withBatchedUpdates` passes only the first argument** to the wrapped function — wrap an options object if you need more.
- **An image whose file arrives before its element** isn't drawn until Excalidraw's next image refresh; `FileSync` calls `addFiles([])` once the element is there to load it right away.
- **Touch input is filtered before Excalidraw sees it** (`tabletInput.ts`, window listeners in the capture phase). If a touch seems to do nothing on the canvas, check pen mode (`excalidrawAPI.getAppState().penMode`) — in pen mode fingers only move the view. New window listeners added for touch handling run _after_ the filter, so they never see swallowed touches.
- **Top bar / footer content must not shrink** (`flex-shrink: 0`): `useFitLevel` detects overflow, and squeezed content (an ellipsized page name, a wrapped "1 / 5") never overflows, so it would never go compact. The footer spans the screen with a padding, the top bar is inset — `fit.ts` measures against the padded edge.
- **Others' strokes being drawn aren't in the scene** (`excalidrawAPI.getSceneElements()`) until they're finished — they're on `session.liveStrokes`. Code that needs "everything on the page right now" must look at both.
- **Something heavy on the main thread stalls everyone's strokes on that screen** (incoming messages wait). Run it through `runWhenQuiet` (thumbnails.ts) and measure with `latency.mjs --elements=800 --cpu=4`.
- **Our own synthetic events** (`contextmenu` for the long press, `pointerdown` on `<body>` to close menus) pass through `tabletInput.ts`'s listeners too; it ignores them while `dispatching` is set.
- **Chrome can't emulate a pen from DevTools' device toolbar**, but the protocol can: `Input.dispatchMouseEvent` with `pointerType: "pen"` (see `e2e/tablet.mjs`). Pen and touch can be mixed in one test (a palm during a stroke).
- **Stroke patches assume strokes only grow** (points appended, start unchanged). If Excalidraw ever rewrites points while drawing, `createPatch` notices (first/last point check) and the full element is sent — correct, just more bytes.

## Conventions

- Server code is plain TypeScript bundled by `whiteboard-server/build.mjs` (esbuild) into `dist/server.mjs` with no runtime dependencies.
- App code imports the Excalidraw packages from source via Vite aliases (same as `excalidraw-app`). Don't modify `packages/` unless unavoidable — and list every such change in `decisions.md` → "Changes to packages/".
- Shared types live in `whiteboard-server/src/protocol.ts` and are imported by the app with `import type` only.
- Keep user-facing docs (`WHITEBOARD.md`) and these notes up to date.
