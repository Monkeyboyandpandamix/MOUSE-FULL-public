const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const { isAppUrl, classifyUrl } = require('./urlPolicy.cjs');

let mainWindow;
let serverProcess;
let isQuitting = false;
const isDev = !app.isPackaged;
let PORT = parseInt(process.env.PORT || '5000', 10);

// One copy at a time: a second would start a second server on the same data
// folder, and two writers corrupt it. The second launch focuses the first.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
}

/** Ends the server; on Windows also the Python bridges it started. */
function signalServer(child, force) {
  if (process.platform === 'win32') {
    // Windows has no SIGTERM: kill() ends only the server process and leaves
    // its children running. taskkill /T ends the whole tree.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => child.kill());
    return;
  }
  child.kill(force ? 'SIGKILL' : 'SIGTERM');
}

// The server saves its runtime state and stops its helper programs on
// SIGTERM, and exits by itself within 6 s (server/index.ts).
const SERVER_STOP_GRACE_MS = 7000;

/** Stops the server and resolves once it has exited. */
function stopServer() {
  const child = serverProcess;
  serverProcess = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  console.log('Shutting down server...');
  return new Promise((resolve) => {
    const forceTimer = setTimeout(() => {
      console.log('Server did not stop in time; ending it.');
      signalServer(child, true);
    }, SERVER_STOP_GRACE_MS);
    child.once('close', () => {
      clearTimeout(forceTimer);
      resolve();
    });
    signalServer(child, false);
  });
}

let serverStopped = false;

process.on('SIGINT', () => app.quit());
process.on('SIGTERM', () => app.quit());

function getDataPath() {
  const userDataPath = app.getPath('userData');
  const dataPath = path.join(userDataPath, 'data');
  if (!fs.existsSync(dataPath)) {
    fs.mkdirSync(dataPath, { recursive: true });
  }
  return dataPath;
}

function getAppRoot() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app');
  }
  return path.join(__dirname, '..');
}

function findAvailablePort(startPort) {
  return new Promise((resolve) => {
    const server = require('net').createServer();
    server.listen(startPort, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
    server.on('error', () => {
      resolve(findAvailablePort(startPort + 1));
    });
  });
}

// Up to 60 s: a cold start on a busy or slow machine (first database migration,
// many dependencies to load) can take well over the old 15 s.
function waitForServer(port, maxAttempts = 240) {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const check = () => {
      attempts++;
      http.get(`http://127.0.0.1:${port}/api/health`, (res) => {
        if (res.statusCode === 200) {
          resolve();
        } else if (attempts < maxAttempts) {
          setTimeout(check, 250);
        } else {
          reject(new Error('Server health check failed'));
        }
      }).on('error', () => {
        if (attempts < maxAttempts) {
          setTimeout(check, 250);
        } else {
          reject(new Error('Server not responding'));
        }
      });
    };
    // Start checking immediately, no delay
    check();
  });
}

async function startServer() {
  PORT = await findAvailablePort(PORT);
  console.log(`Using port: ${PORT}`);
  
  const appRoot = getAppRoot();
  const serverPath = path.join(appRoot, 'dist', 'index.cjs');
  const dataPath = getDataPath();
  
  if (!fs.existsSync(serverPath)) {
    throw new Error(`Server bundle not found at: ${serverPath}`);
  }
  
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: PORT.toString(),
    DATA_DIR: dataPath,
    ELECTRON_APP: 'true'
  };

  // Packaged: run the server on the app's own Electron binary in Node mode, so
  // the app needs no system Node and native modules match the ABI electron-builder
  // rebuilt them for. Development: the repo's node_modules are built for the
  // system Node, so use that.
  const nodePath = app.isPackaged ? process.execPath : 'node';
  if (app.isPackaged) env.ELECTRON_RUN_AS_NODE = '1';

  serverProcess = spawn(nodePath, [serverPath], {
    env,
    cwd: appRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  serverProcess.stdout.on('data', (data) => {
    console.log(`Server: ${data.toString().trim()}`);
  });

  serverProcess.stderr.on('data', (data) => {
    console.error(`Server Error: ${data.toString().trim()}`);
  });

  serverProcess.on('error', (error) => {
    console.error('Failed to start server:', error);
    dialog.showErrorBox('Server Error', `Failed to start server: ${error.message}`);
  });

  serverProcess.on('close', (code) => {
    console.log(`Server process exited with code ${code}`);
    if (!isQuitting && code !== 0 && code !== null && mainWindow) {
      dialog.showErrorBox('Server Error', `Server exited unexpectedly with code ${code}`);
    }
  });

  await waitForServer(PORT);
  console.log('Server is ready');
}

function createWindow() {
  const preloadPath = app.isPackaged
    ? path.join(process.resourcesPath, 'app', 'electron', 'preload.cjs')
    : path.join(__dirname, 'preload.cjs');
  const windowIconPath = app.isPackaged
    ? path.join(process.resourcesPath, 'app', 'electron', 'icon.png')
    : path.join(__dirname, 'icon.png');
    
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 768,
    title: 'M.O.U.S.E. Ground Control Station',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: preloadPath
    },
    autoHideMenuBar: true,
    backgroundColor: '#1a1a2e',
    show: false,
    icon: windowIconPath
  });

  const url = `http://127.0.0.1:${PORT}`;
  
  mainWindow.loadURL(url);
  
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  let loadAttempts = 0;
  const maxLoadAttempts = 5;
  
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // A failed iframe (e.g. a Drive video preview while offline) or an aborted
    // load (-3, superseded navigation) is not the app failing to load: do not
    // reload the whole GCS for it.
    if (!isMainFrame || errorCode === -3 || !mainWindow || mainWindow.isDestroyed()) return;
    loadAttempts++;
    console.log(`Load failed (attempt ${loadAttempts}): ${errorDescription}`);
    if (loadAttempts < maxLoadAttempts) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(url);
      }, 1000);
    } else {
      dialog.showErrorBox('Connection Error', 
        'Failed to connect to the application server. Please try restarting the application.');
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // RI-SEC7 / ELECTRON-NAV: only this shell's own origin (exact port) loads
  // in an app window, where the preload's electronAPI is available. Any other
  // localhost port used to be allowed too. Other http(s) URLs open in the
  // system browser; every other scheme is denied.
  mainWindow.webContents.setWindowOpenHandler(({ url: externalUrl }) => {
    const kind = classifyUrl(externalUrl, PORT);
    if (kind === 'app') return { action: 'allow' };
    if (kind === 'external') shell.openExternal(new URL(externalUrl).toString());
    return { action: 'deny' };
  });

  // The window itself must not navigate away from the GCS (a link or a
  // redirect would otherwise load a foreign page with the preload attached).
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const kind = classifyUrl(targetUrl, PORT);
    if (kind === 'app') return;
    event.preventDefault();
    if (kind === 'external') shell.openExternal(new URL(targetUrl).toString());
  });
}

/** IPC is answered only for the GCS page itself. */
function fromApp(event) {
  const url = event && event.senderFrame ? event.senderFrame.url : '';
  if (!isAppUrl(url, PORT)) throw new Error('IPC refused: sender is not the GCS window');
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return;
  console.log('Starting M.O.U.S.E. Ground Control Station...');
  console.log('Data directory:', getDataPath());
  
  // Show splash screen immediately for better perceived performance
  const splashPath = path.join(__dirname, 'splash.html');
  mainWindow = new BrowserWindow({
    width: 500,
    height: 400,
    frame: false,
    transparent: false,
    resizable: false,
    center: true,
    backgroundColor: '#1a1a2e',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });
  mainWindow.loadFile(splashPath);
  mainWindow.show();
  
  try {
    await startServer();
    console.log('Server started successfully');
    
    // Close splash and open main window
    mainWindow.close();
    createWindow();
    showBootstrapCredentialsNotice();
  } catch (error) {
    console.error('Failed to start server:', error);
    dialog.showErrorBox('Startup Error', `Failed to start server: ${error.message}`);
    app.quit();
    return;
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

// Hold the quit until the server has stopped, so it can save its state and
// end its helper programs instead of being cut off mid-write.
app.on('before-quit', (event) => {
  if (serverStopped) return;
  event.preventDefault();
  if (isQuitting) return;
  isQuitting = true;
  stopServer().finally(() => {
    serverStopped = true;
    app.quit();
  });
});

/**
 * On first start the server creates the admin, operator and viewer accounts
 * with random passwords and writes them to a file only this user can read.
 * Tell the operator where it is; nothing else would.
 */
function showBootstrapCredentialsNotice() {
  const file = path.join(getDataPath(), 'bootstrap_credentials.txt');
  if (!fs.existsSync(file)) return;
  dialog
    .showMessageBox(mainWindow, {
      type: 'info',
      title: 'First sign-in',
      message: 'Sign-in accounts were created with random passwords.',
      detail: `They are in:\n${file}\n\nSign in, change the passwords in Admin > Users, then delete the file.`,
      buttons: ['Show file', 'OK'],
      defaultId: 0,
    })
    .then(({ response }) => {
      if (response === 0) shell.showItemInFolder(file);
    })
    .catch(() => {});
}

ipcMain.handle('get-data-path', (event) => {
  fromApp(event);
  return getDataPath();
});

ipcMain.handle('show-open-dialog', async (event, options) => {
  fromApp(event);
  return dialog.showOpenDialog(mainWindow, options);
});

ipcMain.handle('show-save-dialog', async (event, options) => {
  fromApp(event);
  return dialog.showSaveDialog(mainWindow, options);
});

ipcMain.handle('get-app-version', (event) => {
  fromApp(event);
  return app.getVersion();
});
