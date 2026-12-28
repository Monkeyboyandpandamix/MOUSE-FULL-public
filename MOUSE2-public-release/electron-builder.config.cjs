module.exports = {
  appId: 'com.mouse.groundcontrol',
  productName: 'M.O.U.S.E. Ground Control Station',
  directories: {
    output: 'electron-dist',
    buildResources: 'electron'
  },
  // The server runs as a separate process with the app folder as its working
  // directory: it loads its non-bundled dependencies from node_modules (the
  // production dependencies electron-builder copies in), spawns the Python
  // bridges in scripts/, and reads plugins/ and the airspace data. None of that
  // can run from inside an asar archive, so the app is not packed into one.
  files: [
    'dist/**/*',
    'electron/**/*',
    'scripts/**/*.py',
    // Flight-controller Lua scripts an operator uploads from the app.
    'scripts/**/*.lua',
    // The Python dependency list the start-up check points operators to.
    'requirements.txt',
    'plugins/**/*',
    'client/public/airspace/**/*',
    'server/db/migrations/**/*',
    'package.json',
    '!**/__pycache__/**'
  ],
  asar: false,
  // package.json has no "main" (the web build does not need one); the desktop
  // app starts from the Electron main process.
  extraMetadata: { main: 'electron/main.cjs' },
  win: {
    target: [
      {
        target: 'nsis',
        arch: ['x64']
      },
      {
        target: 'portable',
        arch: ['x64']
      }
    ],
    icon: 'electron/icon.png',
    artifactName: '${productName}-${version}-Windows.${ext}'
  },
  mac: {
    target: [
      {
        target: 'dmg',
        arch: ['x64', 'arm64']
      }
    ],
    icon: 'electron/icon.png',
    category: 'public.app-category.utilities',
    artifactName: '${productName}-${version}-Mac.${ext}'
  },
  linux: {
    target: [
      {
        target: 'AppImage',
        arch: ['x64']
      },
      {
        target: 'deb',
        arch: ['x64']
      }
    ],
    icon: 'electron/icon.png',
    category: 'Utility',
    artifactName: '${productName}-${version}-Linux.${ext}'
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'M.O.U.S.E. GCS'
  },
  dmg: {
    contents: [
      {
        x: 130,
        y: 220
      },
      {
        x: 410,
        y: 220,
        type: 'link',
        path: '/Applications'
      }
    ]
  }
};
