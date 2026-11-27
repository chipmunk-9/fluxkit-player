# Contributing

## Setup

```bash
npm ci
npm run dev        # demo at http://localhost:5173
```

## Before a PR

```bash
npm run typecheck
npm run lint
npm test
npm run test:coverage
npm run build
```

For UI / streaming changes also run:

```bash
npm run test:e2e   # needs Chrome + network
```

E2E uses `google-chrome` by default. Override it with `CHROME_BIN`:

```bash
CHROME_BIN=/usr/bin/chromium npm run test:e2e
```

Firefox uses geckodriver (set `GECKODRIVER` when it is not on `PATH`):

```bash
npm run test:e2e:firefox
GECKODRIVER=/snap/bin/geckodriver npm run test:e2e:firefox
```

## Style

- TypeScript strict mode; `noUnusedLocals` is enabled.
- ESLint + Prettier: `npm run lint`, `npm run format`.
- Keep public APIs typed and documented in `README.md` / `docs/USAGE.md`.
- New containers/protocols: implement the same `Demuxer`/`Source` interfaces.
- New decoders: implement `Renderer` or `SoftVideoDecoder` and add tests.

## Tests

- Unit tests live in `test/` (Vitest).
- End-to-end tests live in `e2e/` (headless Chrome + CDP).
- Add a fixture-driven test for new demuxers/codecs; avoid relying on private
  network streams for unit tests.

## Commit / release

- Conventional-ish commit messages are appreciated.
- Releases are published from a GitHub Release via
  `.github/workflows/publish.yml` using the `NPM_TOKEN` secret.
