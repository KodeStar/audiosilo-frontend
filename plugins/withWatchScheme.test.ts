import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XcodeProject } from '@bacons/xcode';

/* eslint-disable-next-line @typescript-eslint/no-require-imports -- config plugins are CommonJS */
const { writeWatchScheme } = require('./withWatchScheme');

describe('withWatchScheme', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'watch-scheme-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function project(withWatch: boolean) {
    const targets = withWatch ? ['PHONE', 'WATCH'] : ['PHONE'];
    return new XcodeProject(join(dir, 'AudioSilo.xcodeproj', 'project.pbxproj'), {
      rootObject: 'ROOT',
      objects: {
        ROOT: { isa: 'PBXProject', targets },
        PHONE: { isa: 'PBXNativeTarget', name: 'AudioSilo' },
        WATCH: { isa: 'PBXNativeTarget', name: 'AudioSiloWatch', productReference: 'PRODUCT' },
        PRODUCT: { isa: 'PBXFileReference', path: 'AudioSiloWatch.app' },
      },
    } as ConstructorParameters<typeof XcodeProject>[1]);
  }

  it('writes one shared scheme that builds, launches and profiles only the watch', () => {
    const p = project(true);
    writeWatchScheme(p);
    const xml = readFileSync(join(p.getSharedSchemesDir(), 'AudioSiloWatch.xcscheme'), 'utf8');
    expect(xml.match(/<BuildableReference/g)).toHaveLength(3);
    expect(xml.match(/BlueprintIdentifier = "WATCH"/g)).toHaveLength(3);
    expect(xml.match(/BuildableName = "AudioSiloWatch.app"/g)).toHaveLength(3);
    expect(xml.match(/ReferencedContainer = "container:AudioSilo.xcodeproj"/g)).toHaveLength(3);
    expect(xml).toContain('buildForArchiving = "YES"');
    expect(xml).toContain('LastUpgradeVersion = "2600"');
    expect(xml).not.toContain('"AudioSilo.app"');
  });

  it('skips a project without a watch target', () => {
    const p = project(false);
    writeWatchScheme(p);
    expect(p.getSchemes()).toEqual([]);
  });
});
