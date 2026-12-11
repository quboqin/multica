const { withAndroidManifest, withDangerousMod } = require("expo/config-plugins");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

function validateNativeTestEnvironment(env) {
  if (env.GITHUB_ACTIONS !== "true" || env.RUNNER_ENVIRONMENT !== "github-hosted" || env.APP_ENV !== "development") {
    throw new Error("Native document test configuration requires an ephemeral hosted development build");
  }
  if (env.EXPO_PUBLIC_API_URL !== "http://127.0.0.1:18124") {
    throw new Error("Native document tests require the isolated loopback API");
  }
}

module.exports = function withNativeDocumentTest(config) {
  validateNativeTestEnvironment(process.env);
  config.ios = { ...config.ios, bundleIdentifier: "ai.multica.mobile.documenttest", appleTeamId: undefined,
    infoPlist: { ...config.ios?.infoPlist, NSAppTransportSecurity: { NSAllowsLocalNetworking: true } } };
  config.android = { ...config.android, package: "ai.multica.mobile.documenttest" };
  config = withAndroidManifest(config, (mod) => {
    const application = mod.modResults.manifest.application[0];
    application.$["android:networkSecurityConfig"] = "@xml/document_test_network_security";
    return mod;
  });
  return withDangerousMod(config, ["android", (mod) => {
    const directory = join(mod.modRequest.platformProjectRoot, "app/src/main/res/xml");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "document_test_network_security.xml"), '<?xml version="1.0" encoding="utf-8"?><network-security-config><base-config cleartextTrafficPermitted="false"/><domain-config cleartextTrafficPermitted="true"><domain includeSubdomains="false">127.0.0.1</domain><domain includeSubdomains="false">localhost</domain></domain-config></network-security-config>');
    return mod;
  }]);
};
module.exports.validateNativeTestEnvironment = validateNativeTestEnvironment;
