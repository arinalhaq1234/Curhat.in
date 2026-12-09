'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { withFinalizedMod } = require('expo/config-plugins');

// Expo generates the logo bitmaps; this mod only controls their native layout.
module.exports = function withCurhatinLauncher(config) {
  return withFinalizedMod(config, ['android', async (mod) => {
    const res = path.join(mod.modRequest.platformProjectRoot, 'app/src/main/res');
    const folder = path.join(res, 'mipmap-anydpi-v26');
    const xml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">',
      '  <background android:drawable="@color/iconBackground"/>',
      '  <foreground>',
      '    <inset android:drawable="@mipmap/ic_launcher_foreground"',
      '      android:insetLeft="25%" android:insetTop="25%"',
      '      android:insetRight="25%" android:insetBottom="25%"/>',
      '  </foreground>',
      '</adaptive-icon>',
      '',
    ].join('\n');
    await fs.mkdir(folder, { recursive: true });
    for (const name of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
      await fs.writeFile(path.join(folder, name), xml, 'utf8');
    }
    return mod;
  }]);
};
