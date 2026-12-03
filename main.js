const { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, nativeImage, desktopCapturer, session, screen } = require('electron');
const path = require('path');

let controlsWindow = null;
let questionWindow = null;
let answerWindow = null;
let tray = null;

function applyStealthSettings(win) {
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
}

function registerShortcutSafe(accelerator, handler) {
  try {
    const ok = globalShortcut.register(accelerator, handler);
    if (!ok) console.warn(`Failed to register global shortcut: ${accelerator}`);
  } catch (e) {
    console.warn(`Error registering shortcut ${accelerator}:`, e.message);
  }
}

function createWindows() {
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: screenWidth } = primaryDisplay.workAreaSize;

  const commonOptions = {
    frame: false,
    transparent: true,
    hasShadow: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    ...(process.platform === 'win32' ? { type: 'toolbar' } : {}),
    resizable: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false
    }
  };

  // 1. ANSWER WINDOW (Top-Center by default directly under laptop camera lens!)
  const ansWidth = 460;
  const ansHeight = 280;
  const ansX = Math.round((screenWidth - ansWidth) / 2);
  const ansY = 0; // Touching the top bezel directly below the camera lens!

  answerWindow = new BrowserWindow({
    ...commonOptions,
    width: ansWidth,
    height: ansHeight,
    minWidth: 280,
    minHeight: 160,
    x: ansX,
    y: ansY
  });
  answerWindow.loadFile('answer.html');
  applyStealthSettings(answerWindow);

  // 2. QUESTION WINDOW (Left of Answer by default)
  const qWidth = 380;
  const qHeight = 220;
  const qX = Math.max(10, ansX - qWidth - 10);
  const qY = 0;

  questionWindow = new BrowserWindow({
    ...commonOptions,
    width: qWidth,
    height: qHeight,
    minWidth: 260,
    minHeight: 140,
    x: qX,
    y: qY
  });
  questionWindow.loadFile('question.html');
  applyStealthSettings(questionWindow);

  // 3. CONTROLS WINDOW (Right of Answer by default)
  const ctrlWidth = 360;
  const ctrlHeight = 410;
  const ctrlX = Math.min(screenWidth - ctrlWidth - 10, ansX + ansWidth + 10);
  const ctrlY = 0;

  controlsWindow = new BrowserWindow({
    ...commonOptions,
    width: ctrlWidth,
    height: ctrlHeight,
    minWidth: 280,
    minHeight: 240,
    x: ctrlX,
    y: ctrlY
  });
  controlsWindow.loadFile('index.html');
  applyStealthSettings(controlsWindow);

  // Loopback audio handler (System Audio / Google Meet output capture)
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    try {
      desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
        if (sources.length > 0 && process.platform === 'win32') {
          callback({ video: sources[0], audio: 'loopback' });
        } else if (sources.length > 0) {
          callback({ video: sources[0] });
        } else {
          callback({ video: null, audio: null });
        }
      }).catch((err) => {
        console.error('Display media request error:', err);
        callback({ video: null, audio: null });
      });
    } catch (e) {
      callback({ video: null, audio: null });
    }
  });

  // Global Shortcuts
  // 1. Ctrl + Shift + H: Toggle Hide / Show ALL 3 Windows together
  registerShortcutSafe('CommandOrControl+Shift+H', () => {
    const wins = [controlsWindow, questionWindow, answerWindow].filter(w => w && !w.isDestroyed());
    const anyVisible = wins.some(w => w.isVisible());
    wins.forEach(w => {
      if (anyVisible) w.hide(); else { w.show(); }
    });
  });

  // 2. Alt + I & Alt + R: Global Push-to-Talk / Toggle Record Interviewer (System Audio)
  registerShortcutSafe('Alt+I', () => {
    if (controlsWindow && !controlsWindow.isDestroyed()) {
      controlsWindow.webContents.send('toggle-recording-hotkey');
    }
  });

  registerShortcutSafe('Alt+R', () => {
    if (controlsWindow && !controlsWindow.isDestroyed()) {
      controlsWindow.webContents.send('toggle-recording-hotkey');
    }
  });

  // 3. Alt + C: Global Solve Copied Code / Chat message
  registerShortcutSafe('Alt+C', () => {
    if (controlsWindow && !controlsWindow.isDestroyed()) {
      controlsWindow.webContents.send('solve-clipboard-code');
    }
  });

  // 4. Alt + N: Solution 1 - Camera Notch Mode (Snaps Answer window right under webcam)
  registerShortcutSafe('Alt+N', () => {
    if (!answerWindow || answerWindow.isDestroyed()) return;
    const { width: sW } = screen.getPrimaryDisplay().workAreaSize;
    const w = 460;
    const x = Math.round((sW - w) / 2);
    answerWindow.setBounds({ x, y: 0, width: w, height: 280 });
  });

  // 5. Alt + P: Global Record YOUR OWN Voice (Mic)
  registerShortcutSafe('Alt+P', () => {
    if (controlsWindow && !controlsWindow.isDestroyed()) {
      controlsWindow.webContents.send('toggle-mic-recording-hotkey');
    }
  });

  // 6. Ctrl + Shift + Q: Exit Application
  registerShortcutSafe('CommandOrControl+Shift+Q', () => {
    app.quit();
  });

  // Zero-Click Hover Focus: Automatically focuses window when mouse hovers over it
  ipcMain.on('window-focus-request', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    if (senderWin && !senderWin.isDestroyed() && !senderWin.isFocused()) {
      senderWin.focus();
    }
  });

  // IPC Relays between the 3 Floating Windows
  // Broadcast data from controls to question and answer windows
  ipcMain.on('sync-data', (event, data) => {
    if (questionWindow && !questionWindow.isDestroyed()) {
      questionWindow.webContents.send('sync-data', data);
    }
    if (answerWindow && !answerWindow.isDestroyed()) {
      answerWindow.webContents.send('sync-data', data);
    }
  });

  // Request initial sync from Controls once popup windows finish loading
  ipcMain.on('request-initial-sync', () => {
    if (controlsWindow && !controlsWindow.isDestroyed()) {
      controlsWindow.webContents.send('request-initial-sync');
    }
  });

  // Forward recording trigger if 'I' or 'P' is pressed inside Question or Answer window
  ipcMain.on('trigger-record', (event, mode) => {
    if (controlsWindow && !controlsWindow.isDestroyed()) {
      controlsWindow.webContents.send('trigger-record', mode);
    }
  });

  ipcMain.on('trigger-stop-record', () => {
    if (controlsWindow && !controlsWindow.isDestroyed()) {
      controlsWindow.webContents.send('trigger-stop-record');
    }
  });

  // Forward manually edited question from Question window to Controls for re-answering
  ipcMain.on('ask-edited-question', (event, payload) => {
    if (controlsWindow && !controlsWindow.isDestroyed()) {
      controlsWindow.webContents.send('ask-edited-question', payload);
    }
  });

  // Window Management
  ipcMain.on('window-minimize', () => {
    const wins = [controlsWindow, questionWindow, answerWindow].filter(w => w && !w.isDestroyed());
    wins.forEach(w => w.hide());
  });

  ipcMain.on('window-close', () => {
    app.quit();
  });

  ipcMain.on('snap-to-camera', () => {
    if (!answerWindow || answerWindow.isDestroyed()) return;
    const { width: sW } = screen.getPrimaryDisplay().workAreaSize;
    const w = 460;
    const x = Math.round((sW - w) / 2);
    answerWindow.setBounds({ x, y: 0, width: w, height: 280 });
  });

  controlsWindow.on('closed', () => { app.quit(); });
}

function createTrayIcon() {
  // 16x16 subtle emerald dot in BGRA format so tray stays clickable on Windows & macOS
  const size = 16;
  const buf = Buffer.alloc(size * size * 4, 0);
  const center = 7.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - center;
      const dy = y - center;
      if (dx * dx + dy * dy <= 28) {
        const idx = (y * size + x) * 4;
        buf[idx] = 129;     // B
        buf[idx + 1] = 185; // G
        buf[idx + 2] = 16;  // R
        buf[idx + 3] = 255; // A
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function createTray() {
  const icon = createTrayIcon();
  tray = new Tray(icon);
  if (process.platform === 'darwin') tray.setTitle('👻');
  tray.setToolTip('Ghost AI Copilot (Invisible on Screen Share)');
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Show / Hide All (Ctrl+Shift+H)', click: () => {
      const wins = [controlsWindow, questionWindow, answerWindow].filter(w => w && !w.isDestroyed());
      const anyVisible = wins.some(w => w.isVisible());
      wins.forEach(w => { if (anyVisible) w.hide(); else w.show(); });
    }},
    { label: 'Toggle Record (Alt+R)', click: () => {
      if (controlsWindow && !controlsWindow.isDestroyed()) controlsWindow.webContents.send('toggle-recording-hotkey');
    }},
    { type: 'separator' },
    { label: 'Exit Application (Ctrl+Shift+Q)', click: () => app.quit() }
  ]);
  tray.setContextMenu(contextMenu);
}

app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock) {
    app.dock.hide();
  }
  createWindows();
  createTray();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindows();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
