import { installSoftWorker, type SoftWorkerScope } from '../src/index';

installSoftWorker(self as unknown as SoftWorkerScope);
