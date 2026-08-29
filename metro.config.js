// Learn more: https://docs.expo.dev/guides/customizing-metro/
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);

// 3D model formats for the turn demo. Metro treats unknown extensions as source
// and fails to parse them, so they have to be declared as assets explicitly.
config.resolver.assetExts.push("glb", "gltf", "bin");

module.exports = config;
