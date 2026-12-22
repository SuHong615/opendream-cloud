// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong
const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const path = require("node:path");
const engine = require("./engine.cjs");

let mainWindow;
let localWindow;

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 780,
    minWidth: 900,
    minHeight: 640,
    title: "OpenDream Code",
    backgroundColor: "#0b1020",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  void mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
}

function openLocal(url) {
  if (localWindow && !localWindow.isDestroyed()) {
    localWindow.focus();
    return;
  }
  localWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    title: "OpenDream Code · 本地工作台",
    backgroundColor: "#0b1020",
  });
  void localWindow.loadURL(url);
}

app.whenReady().then(() => {
  createMainWindow();
  if (process.env.OPENDREAM_SMOKE === "1") void runSmoke();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

/**
 * CI packaged-app smoke: launched with OPENDREAM_SMOKE=1 plus a pre-seeded device token. It
 * proves the real main window loads, the workbench renders the API responses, and the device
 * token returns 200 on the read endpoints while a bogus/revoked token returns 401. Evidence is
 * written to OPENDREAM_SMOKE_OUT as JSON and the app exits with a matching code.
 */
async function runSmoke() {
  const out = process.env.OPENDREAM_SMOKE_OUT;
  const evidence = {
    platform: process.platform,
    pageLoaded: false,
    workbenchVisible: false,
    badge: null,
    tasks: null,
    approvals: null,
    notifications: null,
    revoked: null,
  };
  const finish = (code) => {
    if (out) require("node:fs").writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    app.exit(code);
  };
  try {
    const apiUrl = process.env.OPENDREAM_SMOKE_API_URL;
    const token = process.env.OPENDREAM_SMOKE_TOKEN;
    if (apiUrl && token) {
      engine.saveConfig(app.getPath("userData"), { apiUrl, token, deviceId: "smoke", consoleUrl: apiUrl, pairedAt: new Date().toISOString() });
    }
    await new Promise((resolve) => {
      if (mainWindow.webContents.isLoading()) {
        mainWindow.webContents.once("did-finish-load", resolve);
      } else {
        resolve();
      }
    });
    evidence.pageLoaded = true;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const dom = await mainWindow.webContents.executeJavaScript(
      `({ badge: document.getElementById("conn-badge")?.textContent || null, visible: document.getElementById("tabs")?.hidden === false })`,
    );
    evidence.badge = dom.badge;
    evidence.workbenchVisible = Boolean(dom.visible);

    const config = engine.loadConfig(app.getPath("userData"));
    const tasks = await engine.readWorkbench(config, "/api/v1/tasks");
    const approvals = await engine.readWorkbench(config, "/api/v1/approvals");
    const notifications = await engine.readWorkbench(config, "/api/v1/notifications");
    const revoked = await engine.readWorkbench({ ...config, token: "odc_bogus_smoke_token" }, "/api/v1/tasks");
    evidence.tasks = tasks.status;
    evidence.approvals = approvals.status;
    evidence.notifications = notifications.status;
    evidence.revoked = revoked.status;

    const ok = tasks.ok && approvals.ok && notifications.ok && revoked.code === "device_revoked" && evidence.workbenchVisible;
    finish(ok ? 0 : 1);
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    finish(1);
  }
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

ipcMain.handle("desktop:config", async () => {
  const config = await engine.loadConfig(app.getPath("userData"));
  return { apiUrl: config.apiUrl, deviceId: config.deviceId, paired: Boolean(config.token), consoleUrl: config.consoleUrl };
});

ipcMain.handle("desktop:pick-dir", async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ["openDirectory", "createDirectory"] });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle("desktop:pair", async (_event, input) => {
  const config = await engine.pair(input.apiUrl, input.code, input.name, process.platform, app.getPath("userData"));
  return config;
});

ipcMain.handle("desktop:bootstrap", async (_event, input) => {
  const config = await engine.loadConfig(app.getPath("userData"));
  return engine.bootstrap(config, input.workspaceDir);
});

ipcMain.handle("desktop:start", async (_event, input) => {
  const config = await engine.loadConfig(app.getPath("userData"));
  const url = await engine.startLocalEngine(config, input.workspaceDir);
  return { url };
});

ipcMain.handle("desktop:read-workbench", async (_event, input) => {
  const config = await engine.loadConfig(app.getPath("userData"));
  return engine.readWorkbench(config, input.path, input.query);
});

ipcMain.handle("desktop:stop", async () => {
  engine.stopLocalEngine();
});

ipcMain.handle("desktop:open-local", async (_event, url) => {
  openLocal(url);
});

ipcMain.handle("desktop:open-external", async (_event, url) => {
  await shell.openExternal(url);
});
