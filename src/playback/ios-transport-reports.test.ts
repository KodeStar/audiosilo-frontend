// Exercise the production Swift event rules on hosts with a Swift toolchain.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const swift = spawnSync('swift', ['--version'], { encoding: 'utf8' });
const withSwift =
  swift.error && 'code' in swift.error && swift.error.code === 'ENOENT' ? describe.skip : describe;

withSwift('iOS transport reports', () => {
  let reports: Record<string, unknown>;
  beforeAll(() => {
    const source = readFileSync(
      join(__dirname, '../../modules/audiosilo-player/ios/TransportReports.swift'),
      'utf8',
    );
    const run = spawnSync(
      'swift',
      ['-module-cache-path', join(tmpdir(), 'audiosilo-swift-modules'), '-'],
      {
        input: `import Foundation
${source}
func end(_ remote: Bool) -> [[String: Any]] {
  var events: [[String: Any]] = []
  TransportReports.queueEnded(remoteSeek: remote, index: 1, duration: 73) { name, body in
    events.append([name: body])
  }
  return events
}
let result: [String: Any] = [
  "skip": end(true), "natural": end(false),
  "rebuilding": TransportReports.pausedState(itemFailed: false, waitingForSeek: true),
  "paused": TransportReports.pausedState(itemFailed: false, waitingForSeek: false),
  "failed": TransportReports.pausedState(itemFailed: true, waitingForSeek: false)
]
print(String(decoding: try JSONSerialization.data(withJSONObject: result), as: UTF8.self))
`,
        encoding: 'utf8',
      },
    );
    if (run.status !== 0) throw new Error(run.stderr || String(run.error));
    reports = JSON.parse(run.stdout);
  });
  it('publishes the final file and its measured end before ending a remote skip', () => {
    const end = { trackIndex: 1, position: 73, duration: 73 };
    expect(reports.skip).toEqual([
      { onRemoteMove: end },
      { onProgress: end },
      { onState: { state: 'ended' } },
    ]);
    expect(reports.natural).toEqual([{ onState: { state: 'ended' } }]);
  });
  it('keeps a rebuild loading while its play is waiting for the start seek', () => {
    expect(reports.rebuilding).toBe('loading');
    expect(reports.paused).toBe('paused');
    expect(reports.failed).toBe('loading');
  });
});
