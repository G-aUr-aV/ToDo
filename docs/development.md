# Development

Use Node 24.18 or newer within the Node 24 line. On macOS/Linux, `scripts/local-node.sh <command>` runs any command below with the project-local Node pinned in `.node-version` (see [setup](setup.md#project-local-node-macoslinux)). Run commands from the repository root unless stated otherwise.

## Source layout

| Path | Responsibility |
| --- | --- |
| `app/src/` | Todo React interface |
| `app/core/` | SQLite workspace, legacy vault reader, dates, rollover and recurrence |
| `app/server/` | Fastify API, owner authentication and storage setup |
| `app/public/` | Favicon and app icons, web app manifest with install screenshots, offline page and service worker, icon license and the licensed Geist font |
| `app/scripts/` | Setup, development, build, startup, demo workspace, icon and screenshot rendering, and deployment checks |
| `app/assets/` | Source artwork for the app icon |
| `app/tests/` | Core, API, setup and UI-logic regression tests |
| `.agents/skills/todo-setup/` | Portable agent instructions for setup |
| `Dockerfile`, `compose.yaml`, `start-docker.sh` | Optional server deployment |

See [architecture](architecture.md), [vault format](vault-format.md), [UX](ux.md) and [setup](setup.md).

## Local development

Install dependencies and build with `npm --prefix app run setup`. Point `STATE_PATH` at an unused temporary directory before running `npm --prefix app run dev`. Paths are relative to `app/` unless absolute. The UI listens at http://localhost:4173 and the API at port 4313.

Never use the owner's database or private state for task-writing tests. Keep one server per state directory, and preserve running installations while developing.

To look at the built app with realistic data, run `npm --prefix app run demo`. It starts a server on a free port with a temporary workspace of invented projects and tasks, prints the address and the sign-in file, and deletes the workspace on Ctrl+C.

## Repeatable checks

```sh
npm --prefix app run check
```

`check` runs TypeScript, core/API/setup/UI-logic tests, the production build and a real HTTP startup smoke. The smoke exercises authentication, SQLite persistence, recurrence/checklists, live event shutdown and restart behavior against invented temporary data. It needs loopback access.

To include dependency installation from a clean temporary checkout:

```sh
TODO_SMOKE_CLEAN_INSTALL=1 npm --prefix app run test:setup
```

CI uses the Node version in `.node-version`, runs `check`, and builds the Docker image. For isolated Docker image and Compose-helper checks, follow the [Docker runbook](docker.md). Results go to standard output.

## Browser acceptance

Use the demo workspace or another invented workspace to check Todo: capture, schedule, completion/Undo, concurrent edits from two tabs, retained drafts after a stale save, reminders, recurrence, sign-out/reconnect, narrow layouts and keyboard navigation. Test the mobile keyboard and inline editor on the destination device. Native screen readers, notification permissions, long sessions and deployment-specific backup/restore need direct acceptance.

## Icons and install screenshots

The app icon artwork is `app/assets/app-icon.svg`; the small browser-tab icon is `app/public/favicon.svg`. After changing either, or the look of the app, regenerate the PNG icons and the screenshots Chrome shows when installing Todo:

```sh
npm --prefix app run build
npm --prefix app run assets
```

This needs Google Chrome; set `CHROME_PATH` if it is not in the usual place. Pass `-- icons` or `-- screenshots` to render one set. Screenshots come from the demo workspace, and their sky follows the current time of day.

## Optional Sites packaging

The static Sites adapter in `app/worker/` and hosting configuration in `app/.openai/` are retained. They do not replace the Node server. `npm test` covers the adapter and packaging. To package a build, run `node scripts/prepare-sites-build.mjs` from `app/` after `npm run build`.

Generated `dist/` output and `node_modules/` are ignored. Real task data, `.todo-state/` and local `.env` files also stay outside version control.
