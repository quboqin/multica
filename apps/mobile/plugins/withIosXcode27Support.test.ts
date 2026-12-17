// @vitest-environment node
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const plugin = require("./withIosXcode27Support.js");

/** Minimal replica of the Expo Podfile prebuild template. */
const PODFILE_TEMPLATE = `platform :ios, '16.0'
install! 'cocoapods', :deterministic_uuids => true

target 'Multica' do
  use_expo_runtime!

  use_react_native!(
    :path => config[:reactNativePath]
  )

  post_install do |installer|
    react_native_post_install(
      installer,
      config[:reactNativePath],
      :mac_catalyst_enabled => false
    )
  end
end
`;

it("leaves scene and AppDelegate mods to Expo's configured scene support", () => {
  const config = plugin({ name: "Fixture", slug: "fixture" });
  expect(Object.keys(config.mods.ios)).toEqual(["podfile"]);
});

describe("applyPodDeploymentTarget", () => {
  it("raises every pod target to the app deployment target inside post_install", () => {
    const contents = plugin.applyPodDeploymentTarget(PODFILE_TEMPLATE);

    expect(contents).toContain(
      "min_deployment_target = podfile_properties['ios.deploymentTarget'] || '16.0'",
    );
    const postInstall = contents.indexOf("post_install do |installer|");
    const bump = contents.indexOf("min_deployment_target");

    expect(postInstall).toBeGreaterThan(-1);
    expect(bump).toBeGreaterThan(postInstall);
    expect(contents).toContain("IPHONEOS_DEPLOYMENT_TARGET");
  });

  it("is idempotent", () => {
    const once = plugin.applyPodDeploymentTarget(PODFILE_TEMPLATE);
    const twice = plugin.applyPodDeploymentTarget(once);

    expect(twice).toBe(once);
  });

  it("throws with a pointer to the plugin when the post_install hook is missing", () => {
    const drifted = PODFILE_TEMPLATE.replace(/post_install[\s\S]*?end\n/, "");

    expect(() => plugin.applyPodDeploymentTarget(drifted)).toThrow(
      /apps\/mobile\/plugins\/withIosXcode27Support\.js/,
    );
  });
});
