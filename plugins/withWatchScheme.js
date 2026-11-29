const { PBXNativeTarget, XcodeProject } = require('@bacons/xcode');
const { withFinalizedMod, IOSConfig } = require('expo/config-plugins');

/** apple-targets creates a fresh target ID on prebuild. Give just that target a shared scheme
 * so building the watch does not pull in the iPhone app and its pods. */
function writeWatchScheme(project) {
  const watch = project.rootObject.props.targets.find(
    (target) => PBXNativeTarget.is(target) && target.props.name === 'AudioSiloWatch',
  );
  if (!watch) return;
  const scheme = project.createSchemeForTarget(watch);
  // As Xcode 26 writes it, so Xcode does not offer to upgrade the scheme.
  scheme.props.lastUpgradeVersion = '2600';
  project.saveScheme(scheme);
}

module.exports = (config) =>
  withFinalizedMod(config, [
    'ios',
    (cfg) => {
      const file = IOSConfig.Paths.getPBXProjectPath(cfg.modRequest.projectRoot);
      writeWatchScheme(XcodeProject.open(file));
      return cfg;
    },
  ]);
module.exports.writeWatchScheme = writeWatchScheme;
