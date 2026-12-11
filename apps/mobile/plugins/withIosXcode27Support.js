/**
 * Raise transitive pod deployment targets for the selected iOS SDK.
 * Scene lifecycle is owned by expo-build-properties enableSceneSupport.
 */
const { withPodfile } = require("expo/config-plugins");

/**
 * Raises every pod target to the app's deployment target. Xcode 27 rejects
 * targets below iOS 15.0, and modules such as expo-router need iOS 16 APIs.
 */
function applyPodDeploymentTarget(podfileContents) {
  let contents = podfileContents;

  if (contents.includes("min_deployment_target")) {
    return contents;
  }

  const postInstall = contents.match(
    /post_install do \|installer\|[\s\S]*?\n  end\n/,
  );
  if (!postInstall) {
    throw new Error(
      "withIosXcode27Support could not find the Podfile post_install hook. The Expo Podfile " +
        "template changed — update the anchor in apps/mobile/plugins/withIosXcode27Support.js.",
    );
  }

  const bump = [
    "    # Xcode 27 rejects pod targets below iOS 15.0 (iosMath ships 6.0, RNSVG",
    "    # 12.4) and expo-router's iOS code needs iOS 16 APIs, so raise every pod",
    "    # target to the app's deployment target.",
    "    min_deployment_target = podfile_properties['ios.deploymentTarget'] || '16.0'",
    "    installer.pods_project.targets.each do |target|",
    "      target.build_configurations.each do |config|",
    "        current = config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']",
    "        next unless current.to_s =~ /\\A\\d/",
    "        if Gem::Version.new(current) < Gem::Version.new(min_deployment_target)",
    "          config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = min_deployment_target",
    "        end",
    "      end",
    "    end",
    "",
  ].join("\n");

  contents = contents.replace(
    postInstall[0],
    postInstall[0].replace(/\n  end\n$/, `\n${bump}  end\n`),
  );

  return contents;
}

module.exports = function withIosXcode27Support(config) {
  return withPodfile(config, (config) => {
    config.modResults.contents = applyPodDeploymentTarget(config.modResults.contents);
    return config;
  });
};

module.exports.applyPodDeploymentTarget = applyPodDeploymentTarget;
