// Module worker for off-main-thread software decoding.
// Serve this file next to your app (or bundle it with `?worker`) and pass its
// URL as `softDecode.worker`.
import { installSoftWorker } from 'fluxkit-player';

installSoftWorker(self);
