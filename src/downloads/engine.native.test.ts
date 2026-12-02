// An in-memory file tree standing in for expo-file-system's File/Directory (the calls the
// engine's `moveConnection`, `renameFile` and `downloadFile` make: exists, list, move,
// delete, create, name, parentDirectory, createDownloadTask), with the module's move rule:
// into an EXISTING directory it lands inside it, else it takes the destination's name.
const mockTree = new Map<string, 'dir' | string>(); // uri -> 'dir' or file content
const mockFailMove = { uri: null as string | null };
// `File.createDownloadTask`, answering like the server's ebook route: it takes the
// Authorization header only (never `?token=`), so a download without it fails as Android
// reports a 401.
// Progress comes as iOS sends it since SDK 58: Swift Int64 counts arrive as bigints.
const mockDownloadTask = jest.fn(
  (
    _url: string,
    dest: { uri: string },
    opts: {
      headers?: Record<string, string>;
      onProgress?: (p: { bytesWritten: bigint; totalBytes: bigint }) => void;
    },
  ) => ({
    downloadAsync: async () => {
      if (opts.headers?.Authorization !== 'Bearer t') throw new Error('HTTP 401');
      opts.onProgress?.({ bytesWritten: BigInt(2), totalBytes: BigInt(4) });
      mockTree.set(dest.uri, 'epub');
      return { uri: dest.uri };
    },
  }),
);
jest.mock('expo-file-system', () => {
  const join = (parts: unknown[]) =>
    parts
      .map((p) => (typeof p === 'string' ? p : (p as { uri: string }).uri))
      .join('/')
      .replace(/\/+$/, '');
  const leaf = (uri: string) => uri.slice(uri.lastIndexOf('/') + 1);
  class Entry {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    get name() {
      return leaf(this.uri);
    }
    get parentDirectory() {
      return new MockDirectory(this.uri.slice(0, this.uri.lastIndexOf('/')));
    }
    delete() {
      for (const k of [...mockTree.keys()]) {
        if (k === this.uri || k.startsWith(`${this.uri}/`)) mockTree.delete(k);
      }
    }
    async move(to: Entry) {
      if (mockFailMove.uri === this.uri) throw new Error(`cannot move ${this.uri}`);
      const dest = mockTree.get(to.uri) === 'dir' ? `${to.uri}/${this.name}` : to.uri;
      for (const [k, v] of [...mockTree.entries()]) {
        if (k === this.uri || k.startsWith(`${this.uri}/`)) {
          mockTree.delete(k);
          mockTree.set(dest + k.slice(this.uri.length), v);
        }
      }
      this.uri = dest;
    }
  }
  class MockFile extends Entry {
    async copy(to: Entry, opts?: { overwrite?: boolean }) {
      const v = mockTree.get(this.uri);
      if (v === undefined || v === 'dir') throw new Error(`nothing at ${this.uri}`);
      if (mockTree.has(to.uri) && !opts?.overwrite) throw new Error('Destination already exists');
      mockTree.set(to.uri, v);
    }
    static createDownloadTask(
      url: string,
      dest: MockFile,
      opts: { headers?: Record<string, string> },
    ) {
      return mockDownloadTask(url, dest, opts);
    }
    get exists() {
      const v = mockTree.get(this.uri);
      return v !== undefined && v !== 'dir';
    }
    // iOS's Int64, a bigint since SDK 58: the content's length stands in for the bytes.
    get size() {
      const v = mockTree.get(this.uri);
      return BigInt(v === undefined || v === 'dir' ? 0 : v.length);
    }
  }
  class MockDirectory extends Entry {
    get exists() {
      return mockTree.get(this.uri) === 'dir';
    }
    create() {
      mockTree.set(this.uri, 'dir');
    }
    list() {
      return [...mockTree.entries()]
        .filter(
          ([k]) => k.startsWith(`${this.uri}/`) && !k.slice(this.uri.length + 1).includes('/'),
        )
        .map(([k, v]) => (v === 'dir' ? new MockDirectory(k) : new MockFile(k)));
    }
  }
  return {
    File: MockFile,
    Directory: MockDirectory,
    Paths: {
      document: 'file:///docs',
      totalDiskSpace: BigInt(64_000_000_000),
      availableDiskSpace: BigInt(12_000_000_000),
    },
  };
});

/* eslint-disable import/first */
import { File } from 'expo-file-system';

import { engine } from './engine.native';
/* eslint-enable import/first */

const ROOT = 'file:///docs/downloads';

/** Seed files (and every folder above them) under the downloads root. */
function seed(files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++)
      mockTree.set(`${ROOT}/${parts.slice(0, i).join('/')}`, 'dir');
    mockTree.set(`${ROOT}/${rel}`, content);
  }
  mockTree.set(ROOT, 'dir');
}

/** Every file under the root, relative, with its content. */
const files = () =>
  Object.fromEntries(
    [...mockTree.entries()]
      .filter(([, v]) => v !== 'dir')
      .map(([k, v]) => [k.slice(ROOT.length + 1), v]),
  );

beforeEach(() => {
  mockTree.clear();
  mockFailMove.uri = null;
  mockDownloadTask.mockClear();
});

describe('engine.native moveConnection', () => {
  it("renames the connection's folder: every book, cover and text file follows", async () => {
    seed({
      'srv/1/Book-abc/0.mp3': 'a',
      'srv/1/Book-abc/cover.jpg': 'c',
      'srv/1/Book-abc/meta.json': 'm',
      'srv/2/Other-def/0.m4b': 'o',
      'keep/1/X-1/0.mp3': 'k',
    });
    await engine.moveConnection!('srv', 'srv.3');
    expect(files()).toEqual({
      'srv.3/1/Book-abc/0.mp3': 'a',
      'srv.3/1/Book-abc/cover.jpg': 'c',
      'srv.3/1/Book-abc/meta.json': 'm',
      'srv.3/2/Other-def/0.m4b': 'o',
      'keep/1/X-1/0.mp3': 'k',
    });
    expect(mockTree.has(`${ROOT}/srv`)).toBe(false);
    // The engine's own uris for the new id find them.
    expect(engine.localUri!('srv.3', 1, 'Book', '0.mp3')).toMatch(
      /^file:\/\/\/docs\/downloads\/srv\.3\/1\//,
    );
  });

  it('is a no-op when there is nothing under the old id (moved already, or no downloads)', async () => {
    seed({ 'srv.3/1/B-1/0.mp3': 'a' });
    await engine.moveConnection!('srv', 'srv.3');
    await engine.moveConnection!('srv', 'srv.3');
    expect(files()).toEqual({ 'srv.3/1/B-1/0.mp3': 'a' });
  });

  it('finishes a run cut short: merges what the new folder lacks, keeps what it has, drops the old', async () => {
    seed({
      'srv/1/A-1/0.mp3': 'old-a',
      'srv/1/B-2/0.mp3': 'b',
      'srv/2/C-3/0.mp3': 'c',
      'srv.3/1/A-1/0.mp3': 'moved-a',
    });
    await engine.moveConnection!('srv', 'srv.3');
    expect(files()).toEqual({
      'srv.3/1/A-1/0.mp3': 'moved-a',
      'srv.3/1/B-2/0.mp3': 'b',
      'srv.3/2/C-3/0.mp3': 'c',
    });
    expect(mockTree.has(`${ROOT}/srv`)).toBe(false);
  });

  it('rejects when the folder cannot move, leaving it where it was', async () => {
    seed({ 'srv/1/A-1/0.mp3': 'a' });
    mockFailMove.uri = `${ROOT}/srv`;
    await expect(engine.moveConnection!('srv', 'srv.3')).rejects.toThrow(/cannot move/);
    expect(files()).toEqual({ 'srv/1/A-1/0.mp3': 'a' });
  });

  it('moving back is the same call reversed', async () => {
    seed({ 'srv/1/A-1/0.mp3': 'a' });
    await engine.moveConnection!('srv', 'srv.3');
    await engine.moveConnection!('srv.3', 'srv');
    expect(files()).toEqual({ 'srv/1/A-1/0.mp3': 'a' });
  });
});

describe('engine.native fileExists', () => {
  const uri = `${ROOT}/srv/1/Book-abc/0.mp3`;

  it('a missing file is missing, whatever the caller takes an error for', async () => {
    expect(await engine.fileExists(uri, true)).toBe(false);
    seed({ 'srv/1/Book-abc/0.mp3': 'a' });
    expect(await engine.fileExists(uri)).toBe(true);
  });

  it('a file that cannot be read answers what the caller asked for', async () => {
    const exists = jest.spyOn(File.prototype, 'exists', 'get').mockImplementation(() => {
      throw new Error('EACCES');
    });
    try {
      expect(await engine.fileExists(uri)).toBe(false);
      expect(await engine.fileExists(uri, true)).toBe(true);
    } finally {
      exists.mockRestore();
    }
  });
});

describe('engine.native renameFile', () => {
  const book = `${ROOT}/srv/1/Book-abc`;

  it('renames a stored file in its folder', async () => {
    seed({ 'srv/1/Book-abc/0.mka': 'mp3 bytes' });
    await expect(engine.renameFile!(`${book}/0.mka`, '0.mp3')).resolves.toBe(true);
    expect(files()).toEqual({ 'srv/1/Book-abc/0.mp3': 'mp3 bytes' });
  });

  it('never replaces a file already under the new name', async () => {
    seed({ 'srv/1/Book-abc/0.mka': 'old', 'srv/1/Book-abc/0.mp3': 'new' });
    await expect(engine.renameFile!(`${book}/0.mka`, '0.mp3')).resolves.toBe(false);
    expect(files()).toEqual({ 'srv/1/Book-abc/0.mka': 'old', 'srv/1/Book-abc/0.mp3': 'new' });
  });

  it('resolves false when the file is missing or cannot move, leaving it as it was', async () => {
    seed({ 'srv/1/Book-abc/1.mka': 'x' });
    await expect(engine.renameFile!(`${book}/0.mka`, '0.mp3')).resolves.toBe(false);
    mockFailMove.uri = `${book}/1.mka`;
    await expect(engine.renameFile!(`${book}/1.mka`, '1.mp3')).resolves.toBe(false);
    expect(files()).toEqual({ 'srv/1/Book-abc/1.mka': 'x' });
  });
});

describe('engine.native downloadFile', () => {
  it('hands the request headers to the download task (the ebook route takes no ?token=)', async () => {
    const signal = new AbortController().signal;
    const headers = { Authorization: 'Bearer t' };
    const uri = await engine.downloadFile(
      'srv',
      1,
      'A/Book',
      'book.epub',
      'https://h/ebook',
      undefined,
      signal,
      headers,
    );

    expect(mockDownloadTask).toHaveBeenCalledWith(
      'https://h/ebook',
      expect.objectContaining({ uri }),
      expect.objectContaining({ headers, signal }),
    );
    // Saved under the uri the store keeps (and relocates to).
    expect(uri).toBe(engine.localUri!('srv', 1, 'A/Book', 'book.epub'));
    expect(mockTree.get(uri)).toBe('epub');
  });

  it('reports progress as numbers when the module sends bigints (iOS Int64)', async () => {
    const onProgress = jest.fn();
    await engine.downloadFile(
      'srv',
      1,
      'A/Book',
      'book.epub',
      'https://h/ebook',
      onProgress,
      undefined,
      {
        Authorization: 'Bearer t',
      },
    );
    expect(onProgress).toHaveBeenCalledWith(2, 4);
  });

  // fe#153: the module's reports are throttled (and with no Content-Length never final), and
  // the store keeps the last one as the file's size.
  it('reports the bytes on disk last, once the file is saved', async () => {
    const onProgress = jest.fn();
    mockDownloadTask.mockImplementationOnce((_url, dest, opts) => ({
      downloadAsync: async () => {
        opts.onProgress?.({ bytesWritten: BigInt(1), totalBytes: BigInt(-1) });
        mockTree.set(dest.uri, 'remuxed');
        return { uri: dest.uri };
      },
    }));
    await engine.downloadFile('srv', 1, 'A/Book', '0.mp3', 'https://h/stream', onProgress);
    expect(onProgress.mock.calls).toEqual([
      [1, -1],
      [7, 7],
    ]);
  });
});

describe('engine.native storage', () => {
  it('sums file sizes that arrive as bigints', async () => {
    seed({ 'srv/1/Book-abc/0.mp3': 'abcd', 'srv/2/Other-def/0.m4b': 'xy' });
    await expect(engine.totalBytesUsed()).resolves.toBe(6);
  });

  it('reads the disk space bigints as numbers', async () => {
    await expect(engine.storageEstimate!()).resolves.toEqual({
      scope: 'device',
      capacity: 64_000_000_000,
      free: 12_000_000_000,
    });
  });
});

describe('engine.native copyFile', () => {
  it("copies the reader's cached EPUB into the book's folder, over an old copy, keeping the source", async () => {
    mockTree.set('file:///cache/reader/srv/1/b/book-10.epub', 'epub');
    seed({ 'srv/1/other/0.mp3': 'a' });
    const uri = await engine.copyFile!(
      'srv',
      1,
      'A/Book',
      'book.epub',
      'file:///cache/reader/srv/1/b/book-10.epub',
    );
    expect(uri).toBe(engine.localUri!('srv', 1, 'A/Book', 'book.epub'));
    expect(mockTree.get(uri)).toBe('epub');
    expect(mockTree.get('file:///cache/reader/srv/1/b/book-10.epub')).toBe('epub');

    mockTree.set('file:///cache/reader/srv/1/b/book-10.epub', 'epub2');
    await engine.copyFile!(
      'srv',
      1,
      'A/Book',
      'book.epub',
      'file:///cache/reader/srv/1/b/book-10.epub',
    );
    expect(mockTree.get(uri)).toBe('epub2');
  });

  it('rejects when the source is gone', async () => {
    await expect(
      engine.copyFile!('srv', 1, 'A/Book', 'book.epub', 'file:///cache/gone.epub'),
    ).rejects.toThrow();
  });
});
