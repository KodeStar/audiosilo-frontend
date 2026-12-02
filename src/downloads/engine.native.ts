import { Directory, File, Paths } from 'expo-file-system';

import { nativeNumber } from '@/lib/native-number';
import { pathSlug } from '@/lib/path-slug';

import type { DownloadEngine, DownloadProgressCb } from './types';

const ROOT = 'downloads';

function rootDir(): Directory {
  return new Directory(Paths.document, ROOT);
}

function bookDir(connectionId: string, libraryId: number, path: string): Directory {
  return new Directory(Paths.document, ROOT, connectionId, String(libraryId), pathSlug(path));
}

function connectionDir(connectionId: string): Directory {
  return new Directory(Paths.document, ROOT, connectionId);
}

/**
 * Move everything in `from` into `to`, which exists: an entry `to` lacks is moved over (a
 * rename, inside one volume), a folder both have is merged the same way, and a file both
 * have keeps the copy already in `to` (a run cut short moved it there whole: a move is a
 * rename). `from` is deleted once it is empty. Throws on the first entry that can't move.
 */
async function mergeInto(from: Directory, to: Directory): Promise<void> {
  for (const item of from.list()) {
    const target = item instanceof File ? new File(to, item.name) : new Directory(to, item.name);
    if (!target.exists) await item.move(to);
    else if (item instanceof Directory && target instanceof Directory)
      await mergeInto(item, target);
    else item.delete();
  }
  from.delete();
}

function ensureDir(dir: Directory) {
  if (!dir.exists) dir.create({ intermediates: true });
}

function dirSize(dir: Directory): number {
  let total = 0;
  for (const item of dir.list()) {
    if (item instanceof File) total += nativeNumber(item.size);
    else total += dirSize(item);
  }
  return total;
}

/** Native downloads via expo-file-system, stored under the (persistent) document
 * directory so they survive relaunches and aren't evicted like the cache dir. */
export const engine: DownloadEngine = {
  supported: true,

  async downloadFile(
    connectionId,
    libraryId,
    path,
    fileName,
    url,
    onProgress?: DownloadProgressCb,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ) {
    const dir = bookDir(connectionId, libraryId, path);
    ensureDir(dir);
    const dest = new File(dir, fileName);
    if (dest.exists) dest.delete();
    const task = File.createDownloadTask(url, dest, {
      onProgress: onProgress
        ? (p) => onProgress(nativeNumber(p.bytesWritten), nativeNumber(p.totalBytes))
        : undefined,
      signal,
      headers,
    });
    const file = await task.downloadAsync();
    if (!file) throw new Error('Download did not complete.');
    // The bytes on disk, reported last: the module's reports are throttled, and with no
    // Content-Length the final count may never come. The store keeps it as the file's
    // size (a remuxed MP3 is smaller than the `.mka` the book lists, fe#153).
    if (onProgress) {
      let size = -1;
      try {
        size = nativeNumber(dest.size, -1);
      } catch {
        // unknown: the reports already given stand
      }
      if (size > 0) onProgress(size, size);
    }
    return file.uri;
  },

  async copyFile(connectionId, libraryId, path, fileName, fromUri) {
    const dir = bookDir(connectionId, libraryId, path);
    ensureDir(dir);
    const dest = new File(dir, fileName);
    await new File(fromUri).copy(dest, { overwrite: true });
    return dest.uri;
  },

  async fileExists(localUri, unreadable = false) {
    try {
      return new File(localUri).exists;
    } catch {
      return unreadable;
    }
  },

  // Recompute the absolute uri from the live document root + deterministic
  // (connectionId, libraryId, path) layout, so a stored uri whose container path has
  // since changed still resolves to the file on disk.
  localUri(connectionId, libraryId, path, fileName) {
    return new File(bookDir(connectionId, libraryId, path), fileName).uri;
  },

  async writeText(connectionId, libraryId, path, fileName, text) {
    try {
      // Never (re)create the folder: a book whose download was removed meanwhile has
      // none, and a lone text file there would be orphaned.
      const dir = bookDir(connectionId, libraryId, path);
      if (!dir.exists) return false;
      const file = new File(dir, fileName);
      if (!file.exists) file.create();
      await file.write(text);
      return true;
    } catch {
      return false;
    }
  },

  async readText(connectionId, libraryId, path, fileName) {
    try {
      const file = new File(bookDir(connectionId, libraryId, path), fileName);
      return file.exists ? await file.text() : null;
    } catch {
      return null;
    }
  },

  async removeFile(connectionId, libraryId, path, fileName) {
    try {
      const file = new File(bookDir(connectionId, libraryId, path), fileName);
      if (file.exists) file.delete();
    } catch {
      // best-effort cleanup
    }
  },

  async removeBook(connectionId, libraryId, path) {
    try {
      const dir = bookDir(connectionId, libraryId, path);
      if (dir.exists) dir.delete();
    } catch {
      // best-effort cleanup
    }
  },

  // `downloads/<from>` becomes `downloads/<to>` (the identity migration). Idempotent: no
  // `<from>` = nothing to do (moved already, or never downloaded); no `<to>` = one rename of
  // the folder; both (a run cut short) = merge what `<to>` lacks, then drop `<from>`.
  async moveConnection(fromId, toId) {
    if (fromId === toId) return;
    const from = connectionDir(fromId);
    if (!from.exists) return;
    const to = connectionDir(toId);
    if (!to.exists) await from.move(to);
    else await mergeInto(from, to);
  },

  async renameFile(localUri, toName) {
    try {
      const from = new File(localUri);
      const to = new File(from.parentDirectory, toName);
      if (!from.exists || to.exists) return false;
      await from.move(to);
      return to.exists;
    } catch {
      return false;
    }
  },

  async clearAll() {
    try {
      const root = rootDir();
      if (root.exists) root.delete();
    } catch {
      // best-effort: orphaned files are non-fatal, just wasted space
    }
  },

  async totalBytesUsed() {
    try {
      const root = rootDir();
      return root.exists ? dirSize(root) : 0;
    } catch {
      return 0;
    }
  },

  async storageEstimate() {
    try {
      const capacity = nativeNumber(Paths.totalDiskSpace);
      const free = nativeNumber(Paths.availableDiskSpace, -1);
      return capacity > 0 && free >= 0 ? { scope: 'device', capacity, free } : null;
    } catch {
      return null;
    }
  },
};
