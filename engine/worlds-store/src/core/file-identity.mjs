import fs from 'node:fs';

// Exact file identity (device, inode). NTFS file IDs are 64-bit and often
// exceed 2^53, where a Number stat rounds and two files can compare equal.
// Read identities with bigint stats and record each part exactly: a safe
// integer stays a Number (so every POSIX record keeps its existing form), a
// larger value is its decimal string. Old safe-integer records stay valid.
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
export const exactFileIdPart = value => typeof value === 'bigint' ? (value <= MAX_SAFE ? Number(value) : value.toString()) : value;
export const validFileIdPart = value => Number.isSafeInteger(value) && value >= 0
  || typeof value === 'string' && /^[0-9]{1,20}$/u.test(value) && BigInt(value) > MAX_SAFE && BigInt(value) < 2n ** 64n;
export const sameFileIdPart = (left, right) => validFileIdPart(left) && validFileIdPart(right) && String(left) === String(right);

const identityOf = stat => ({ stat, device: exactFileIdPart(stat.dev), inode: exactFileIdPart(stat.ino) });
/** lstat with exact identity; `stat` is a BigInt stat (compare sizes with Number()). */
export const lstatIdentity = file => identityOf(fs.lstatSync(file, { bigint: true }));
export const statIdentity = file => identityOf(fs.statSync(file, { bigint: true }));
export const fstatIdentity = fd => identityOf(fs.fstatSync(fd, { bigint: true }));
export const lstatIdentityAsync = async file => identityOf(await fs.promises.lstat(file, { bigint: true }));
export const handleIdentity = async handle => identityOf(await handle.stat({ bigint: true }));
/** True when an exact identity names the same file as a recorded one. */
export const sameFileIdentity = (actual, recorded) => sameFileIdPart(actual?.device, recorded?.device) && sameFileIdPart(actual?.inode, recorded?.inode);
