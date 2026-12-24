import { parentPort, workerData } from 'node:worker_threads';
import { assessRepositorySupport } from '@thewrkr/worlds-intake/repository/repository-support-assessment';

try { parentPort.postMessage({ result: assessRepositorySupport(workerData) }); }
catch { parentPort.postMessage({ error: 'ASSESSMENT_WORKER_FAILED' }); }
