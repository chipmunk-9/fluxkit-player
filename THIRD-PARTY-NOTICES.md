# Third-party notices

FluxKit (`fluxkit-player`) is MIT licensed. The optional WASM software decoders
are **not bundled** with this package; they are loaded at runtime only if the
user installs them.

## Optional peer dependencies

| Package                | License           | Project                                |
| ---------------------- | ----------------- | -------------------------------------- |
| `@yume-chan/libde265`  | **LGPL-3.0-only** | https://github.com/yume-chan/libde265  |
| `@yume-chan/h264bsd`   | **Apache-2.0**    | https://github.com/yume-chan/h264bsd   |
| `@enaium/openh264-kmp` | **BSD-2-Clause**  | https://github.com/Enaium/openh264-kmp |

If you install and bundle the LGPL decoder, you are responsible for complying
with the LGPL (including providing the corresponding source and license
notices). `@yume-chan/h264bsd` is Apache-2.0 and requires preserving its
LICENSE/NOTICE. `@enaium/openh264-kmp` wraps Cisco OpenH264 (BSD-2-Clause);
review Cisco's binary-distribution/patent terms for commercial use.

## Demo assets

`demo/bbb-hevc.mp4` is **Big Buck Bunny** (© Blender Foundation), licensed under
[CC-BY 3.0](https://creativecommons.org/licenses/by/3.0/). It is only used by
the demo and is not part of the npm package.

## Development-only tools

TypeScript, Vite, Vitest, ESLint and Prettier are development dependencies and
are not shipped in the published package.
