import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { link, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { R2BucketLike } from '../../core/src/core-worker';

const isErrno = (error: unknown, code: string): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { readonly code?: unknown }).code === code;

const objectPath = (root: string, key: string) =>
  join(root, createHash('sha256').update(key, 'utf8').digest('hex'));

const syncDirectory = async (root: string) => {
  const handle = await open(root, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const encode = (value: ArrayBuffer | string): Uint8Array =>
  typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);

const writeTemporaryObject = async (root: string, bytes: Uint8Array): Promise<string> => {
  const path = join(root, `.tmp-${randomUUID()}`);
  const handle = await open(path, 'wx', 0o600);
  let handleOpen = true;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handleOpen = false;
    return path;
  } catch (error) {
    if (handleOpen) await handle.close().catch(() => undefined);
    await unlink(path).catch(() => undefined);
    throw error;
  }
};

const ensurePrivateDirectory = (directory: string) => {
  let info;
  try {
    info = lstatSync(directory);
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    info = lstatSync(directory);
  }
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700) {
    throw new Error(`Evidence directory must be a private 0700 directory: ${directory}`);
  }
};

export const createFileEvidenceBucket = (root: string): R2BucketLike => {
  const directory = resolve(root);
  ensurePrivateDirectory(directory);

  return {
    get: async (key) => {
      const path = objectPath(directory, key);
      let bytes: Buffer;
      try {
        bytes = await readFile(path);
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return null;
        throw error;
      }
      return {
        size: bytes.byteLength,
        arrayBuffer: async () => Uint8Array.from(bytes).buffer as ArrayBuffer,
      };
    },
    put: async (key, value, options) => {
      const destination = objectPath(directory, key);
      const conditional = options?.onlyIf?.etagDoesNotMatch === '*';
      if (options?.onlyIf !== undefined && !conditional) {
        throw new Error('Unsupported conditional evidence write');
      }
      let temporary: string | undefined = await writeTemporaryObject(directory, encode(value));
      try {
        if (conditional) {
          let created = true;
          try {
            await link(temporary, destination);
          } catch (error) {
            if (!isErrno(error, 'EEXIST')) throw error;
            created = false;
          }
          await unlink(temporary);
          temporary = undefined;
          await syncDirectory(directory);
          return created ? { key } : null;
        }
        await rename(temporary, destination);
        temporary = undefined;
        await syncDirectory(directory);
        return { key };
      } finally {
        if (temporary !== undefined) await unlink(temporary).catch(() => undefined);
      }
    },
  };
};
