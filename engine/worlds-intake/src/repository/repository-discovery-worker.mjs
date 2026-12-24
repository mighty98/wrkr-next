import { parentPort, workerData } from 'node:worker_threads';
import { compileRepositoryDiscovery } from '@thewrkr/worlds-intake/repository/repository-discovery';

try { parentPort.postMessage({result: compileRepositoryDiscovery(workerData)}); }
catch (error) { parentPort.postMessage({error: {name: error?.name ?? 'Error', message: error?.message ?? String(error), code: error?.code, details: error?.details}}); }
