import { readFileSync } from 'fs';
import { join } from 'path';

import type { ExpoConfig } from 'expo/config';

import { APP_DELEGATE_SDK58 } from './__fixtures__/app-delegate-sdk58';
import { MAIN_ACTIVITY_SDK58 } from './__fixtures__/main-activity-sdk58';
import withCarPlay from './withCarPlay';
import withCast, {
  addExpandedController,
  addStopReceiverOnEnd,
  CAST_FRAMEWORK_VERSION,
} from './withCast';

type Mod = (config: Record<string, unknown>) => Promise<{ modResults: unknown }>;

/** The plugins as app.json lists them (withCast BEFORE withCarPlay), applied to a bare
 * config: returns the composed mod of `platform.mod`, which runs every plugin's edit in
 * Expo's real order (the last registered first). */
function composed(platform: 'ios' | 'android', mod: string): Mod {
  let config = { name: 'AudioSilo', slug: 'audiosilo' } as ExpoConfig;
  config = withCast(config);
  config = withCarPlay(config);
  const mods = (config as unknown as { mods: Record<string, Record<string, Mod>> }).mods;
  return mods[platform][mod];
}

async function runMod(platform: 'ios' | 'android', mod: string, modResults: unknown) {
  const result = await composed(
    platform,
    mod,
  )({
    name: 'AudioSilo',
    slug: 'audiosilo',
    modResults,
    modRequest: {
      platform,
      modName: mod,
      projectRoot: '/tmp/app',
      platformProjectRoot: `/tmp/app/${platform}`,
      introspect: false,
    },
  });
  return result.modResults;
}

describe('withCast + withCarPlay: the SDK 58 AppDelegate', () => {
  it('runs both plugins: CarPlay matches the template, then Cast adds its setup', async () => {
    const out = (await runMod('ios', 'appDelegate', {
      contents: APP_DELEGATE_SDK58,
      language: 'swift',
      path: 'AppDelegate.swift',
    })) as { contents: string };
    const src = out.contents;
    // withCarPlay's exact match succeeded (it throws otherwise) and its starter is in.
    expect(src).toContain('AudiosiloScenes.configure(');
    expect(src).toContain('internal import AudiosiloPlayer');
    // The Cast SDK is set up in didFinishLaunching, before the React Native delegate.
    expect(src).toContain('import GoogleCast');
    expect(src.indexOf('import GoogleCast')).toBeLessThan(src.indexOf('import React\n'));
    const setup = src.indexOf('GCKCastContext.setSharedInstanceWith(options)');
    expect(setup).toBeGreaterThan(0);
    expect(setup).toBeLessThan(src.indexOf('let delegate = ReactNativeDelegate()'));
    expect(src).toContain('let receiverAppID = "CC1AD845"');
    expect(src).toContain('options.startDiscoveryAfterFirstTapOnCastButton = true');
    expect(src).toContain('options.suspendSessionsWhenBackgrounded = true');
    // Stop casting stops the receiver's app: set before the shared context is made from it.
    const stop = src.indexOf('options.stopReceiverApplicationWhenEndingSession = true');
    expect(stop).toBeGreaterThan(src.indexOf('let options = GCKCastOptions('));
    expect(stop).toBeLessThan(setup);
    // No automatic expanded controls: the app's full player is the controller.
    expect(src).toContain('useDefaultExpandedMediaControls = false');
  });

  it("never touches what withCarPlay matches: Cast's edits first compose as well", async () => {
    // Expo applies the last registered mod first. Were withCast ever listed after
    // withCarPlay, withCarPlay would see Cast's edits: its exact match must still hold.
    let config = { name: 'AudioSilo', slug: 'audiosilo' } as ExpoConfig;
    config = withCarPlay(config);
    config = withCast(config);
    const mod = (config as unknown as { mods: Record<string, Record<string, Mod>> }).mods.ios
      .appDelegate;
    const out = (await mod({
      modResults: { contents: APP_DELEGATE_SDK58, language: 'swift', path: 'AppDelegate.swift' },
      modRequest: { platform: 'ios', modName: 'appDelegate', introspect: false },
    })) as { modResults: { contents: string } };
    expect(out.modResults.contents).toContain('AudiosiloScenes.configure(');
    expect(out.modResults.contents).toContain('GCKCastContext.setSharedInstanceWith(options)');
  });
});

describe('withCast: Stop casting stops the receiver', () => {
  it('sets the iOS option once, and refuses an AppDelegate without the options block', () => {
    const block =
      '    let options = GCKCastOptions(discoveryCriteria: criteria)\n    options.suspendSessionsWhenBackgrounded = true\n';
    const once = addStopReceiverOnEnd(block);
    expect(once).toContain(
      'options.suspendSessionsWhenBackgrounded = true\n    options.stopReceiverApplicationWhenEndingSession = true\n',
    );
    expect(addStopReceiverOnEnd(once)).toBe(once);
    expect(() => addStopReceiverOnEnd('let delegate = ReactNativeDelegate()')).toThrow();
  });

  const library = (file: string) =>
    readFileSync(
      join(
        __dirname,
        '../node_modules/react-native-google-cast/android/src/main/java/com/reactnative/googlecast',
        file,
      ),
      'utf8',
    );

  it('installs Android receiver discovery on foreground and explicit discovery', () => {
    const manager = library('api/RNGCDiscoveryManager.java');
    expect(manager).toContain('MediaRouter.CALLBACK_FLAG_REQUEST_DISCOVERY');
    expect(manager.match(/requestDiscovery\(context\);/g)).toHaveLength(2);
  });

  it('passes Android media messages to the SDK with omitted idle reasons cleared', () => {
    const client = library('api/RNGCRemoteMediaClient.java');
    expect(client).toContain(
      'client.onMessageReceived(device, namespace, RNGCMediaStatusMessage.withIdleReason(message))',
    );
    const message = library('api/RNGCMediaStatusMessage.java');
    expect(message).toContain(
      '"IDLE".equals(status.optString("playerState")) && !status.has("idleReason")',
    );
    expect(message).toContain('status.put("idleReason", "NONE")');
  });

  it("Android: the Cast dialog's Stop casting, as patched at install, stops the receiver", () => {
    // `patches/react-native-google-cast+4.9.1.patch` (postinstall): a library upgrade that
    // drops the patch fails here instead of leaving the TV playing after Stop casting.
    const factory = library('components/RNGCStopCastingDialogFactory.java');
    expect(factory).toContain('findViewById(android.R.id.button1)');
    expect(factory).toContain('endCurrentSession(true)');
    // Both Cast buttons open it: the app's and the expanded controller's.
    for (const button of [
      'components/RNGoogleCastButtonManager.java',
      'RNGCExpandedControllerActivity.java',
    ]) {
      expect(library(button)).toContain('setDialogFactory(new RNGCStopCastingDialogFactory())');
    }
    // The notification's stop is the SDK's own end with the receiver stopped.
    expect(library('GoogleCastOptionsProvider.java')).toContain(
      'MediaIntentReceiver.ACTION_STOP_CASTING',
    );
  });

  it('Android: no session end stops the receiver by itself (a Wi-Fi drop must not)', () => {
    expect(library('GoogleCastOptionsProvider.java')).not.toContain(
      'setStopReceiverApplicationWhenEndingSession',
    );
  });
});

describe('withCast: Info.plist', () => {
  it('adds the Cast Bonjour services and keeps our local network wording', async () => {
    const ours =
      'AudioSilo uses your local network to reach your AudioSilo server and to find Cast devices to play on.';
    const out = (await runMod('ios', 'infoPlist', {
      NSLocalNetworkUsageDescription: ours,
    })) as Record<string, unknown>;
    expect(out.NSBonjourServices).toEqual(['_googlecast._tcp', '_CC1AD845._googlecast._tcp']);
    expect(out.NSLocalNetworkUsageDescription).toBe(ours);
    // CarPlay's scene manifest is still written alongside.
    expect(out.UIApplicationSceneManifest).toBeDefined();
  });
});

describe('withCast: Android', () => {
  const manifest = () => ({
    manifest: {
      $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
      application: [
        {
          $: { 'android:name': '.MainApplication' },
          activity: [{ $: { 'android:name': '.MainActivity' } }],
        },
      ],
    },
  });

  it('declares the options provider and the expanded controller the notification opens', async () => {
    const out = (await runMod('android', 'manifest', manifest())) as ReturnType<typeof manifest>;
    const app = out.manifest.application[0] as unknown as {
      activity: { $: Record<string, string> }[];
      'meta-data': { $: Record<string, string> }[];
    };
    expect(app['meta-data']).toEqual(
      expect.arrayContaining([
        {
          $: {
            'android:name': 'com.google.android.gms.cast.framework.OPTIONS_PROVIDER_CLASS_NAME',
            'android:value': 'com.reactnative.googlecast.GoogleCastOptionsProvider',
          },
        },
        {
          $: {
            'android:name': 'com.reactnative.googlecast.RECEIVER_APPLICATION_ID',
            'android:value': 'CC1AD845',
          },
        },
      ]),
    );
    const names = app.activity.map((a) => a.$['android:name']);
    expect(names).toEqual([
      '.MainActivity',
      'com.reactnative.googlecast.RNGCExpandedControllerActivity',
    ]);
  });

  it('declares the expanded controller once, however often it runs', () => {
    const once = addExpandedController(manifest() as never);
    const twice = addExpandedController(once);
    const acts = (twice as ReturnType<typeof manifest>).manifest.application[0].activity;
    expect(acts.filter((a) => a.$['android:name'].includes('Expanded'))).toHaveLength(1);
  });

  it('pins play-services-cast-framework (never the plugin default `+`)', async () => {
    const project = (await runMod('android', 'projectBuildGradle', {
      language: 'groovy',
      contents: 'buildscript {\n  ext {\n    minSdkVersion = 24\n  }\n}\n',
    })) as { contents: string };
    expect(project.contents).toContain(`castFrameworkVersion = "${CAST_FRAMEWORK_VERSION}"`);
    const app = (await runMod('android', 'appBuildGradle', {
      language: 'groovy',
      contents: 'apply plugin: "com.android.application"\n\ndependencies {\n}\n',
    })) as { contents: string };
    expect(app.contents).toContain(
      `play-services-cast-framework:\${safeExtGet('castFrameworkVersion', '${CAST_FRAMEWORK_VERSION}')}`,
    );
    expect(CAST_FRAMEWORK_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('initialises the Cast context in MainActivity.onCreate (guarded by the library)', async () => {
    const out = (await runMod('android', 'mainActivity', {
      language: 'kt',
      path: 'MainActivity.kt',
      contents:
        'package app.audiosilo\n\nimport android.os.Bundle\n\nclass MainActivity {\n  override fun onCreate(savedInstanceState: Bundle?) {\n    super.onCreate(null)\n  }\n}\n',
    })) as { contents: string };
    expect(out.contents).toContain('RNGCCastContext.getSharedInstance(this)');
  });

  it("finds its anchor in the SDK 58 template's MainActivity", async () => {
    expect(MAIN_ACTIVITY_SDK58).toContain('super.onCreate(');
    const out = (await runMod('android', 'mainActivity', {
      language: 'kt',
      path: 'MainActivity.kt',
      contents: MAIN_ACTIVITY_SDK58,
    })) as { contents: string };
    const init = out.contents.indexOf('RNGCCastContext.getSharedInstance(this)');
    expect(init).toBeGreaterThan(out.contents.indexOf('override fun onCreate('));
    expect(init).toBeLessThan(out.contents.indexOf('override fun getMainComponentName'));
  });
});
