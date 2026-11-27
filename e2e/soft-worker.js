// Module worker used by the e2e tests (and a template for users).
// The main bundle must expose installSoftWorker; optional WASM modules are
// loaded from the URLs passed in the init message.
import { installSoftWorker } from '/dist/fluxkit.js';

installSoftWorker(self);
