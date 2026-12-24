import fs from 'node:fs';
import path from 'node:path';
import {lstatIdentity,sameFileIdentity,validFileIdPart} from '@thewrkr/worlds-store/core/file-identity';

// These paths live under worker-controlled parents. Identity checks prevent
// deleting a replacement; they are not isolation from hostile same-UID writers.
// `identity` is exact {device, inode} (file-identity.mjs).
export function removeOwnedDirectory(directory, identity) {
  if (!path.isAbsolute(directory) || !validFileIdPart(identity?.device) ||
      !validFileIdPart(identity?.inode) || String(identity.inode) === '0') {
    throw new Error('Invalid owned directory cleanup identity');
  }
  let current;
  try { current = lstatIdentity(directory); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!current.stat.isDirectory() || current.stat.isSymbolicLink() || !sameFileIdentity(current, identity)) {
    throw Object.assign(new Error('Owned directory cleanup identity changed'), {code: 'CLEANUP_UNCONFIRMED'});
  }
  fs.rmSync(directory, {recursive: true});
}
