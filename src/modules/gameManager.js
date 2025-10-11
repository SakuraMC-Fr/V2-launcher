const { app, ipcMain } = require("electron");
const msmc = require("msmc");
const path = require("path");
const axios = require("axios");
const https = require("https");
const http = require("http");
const { URL } = require("url");
const fs = require("fs");
const crypto = require("crypto");
const { ensureFetchPolyfill } = require("./fetchPolyfill");
const berry = require("./logger")();
const { enableUndiciDebugLogging, setDebugLogger } = require("./undiciDebug");

setDebugLogger(berry);
enableUndiciDebugLogging(berry);

ensureFetchPolyfill();

const { Launch } = require("minecraft-java-core");
const remoteConfig = require("../config/remoteServer.json");

module.exports = (win) => {
  class GameManager {
    constructor() {
      this.minecraftDir = process.platform === "win32"
        ? path.join(app.getPath("appData"), ".minecraft")
        : process.platform === "darwin"
          ? path.join(app.getPath("appData"), "minecraft")
          : process.platform === "linux"
            ? path.join(app.getPath("home"), ".minecraft")
            : null;
      this.alreadyLaunched = false;
    }

    stripShaPrefix(hash) {
      return (hash || "").toString().replace(/^sha1:/i, "").toLowerCase();
    }

    sanitizeRelativePath(relativePath) {
      const normalised = path.normalize(relativePath || "").replace(/^([/\\])+/, "");
      if (!normalised || normalised.startsWith("..")) {
        throw new Error(`Unsafe relative path: ${relativePath}`);
      }
      return normalised;
    }

    normaliseInstanceKey(value) {
      const raw = (value ?? "").toString().trim();
      const safe = raw.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
      return safe || "instance";
    }

    resolveInstancePaths(instance, profile, fallbackName) {
      const remotePath = typeof instance?.remotePath === "string" ? instance.remotePath.trim() : "";
      const profileDirectory = typeof profile?.directory === "string" ? profile.directory.trim() : "";
      const fallbackRelative = path.posix.join("instances", this.normaliseInstanceKey(instance?.id || fallbackName));
      const candidate = profileDirectory || remotePath || fallbackRelative;
      let safeRelative;
      try {
        safeRelative = this.sanitizeRelativePath(candidate);
      } catch (err) {
        berry.log(`Invalid instance directory '${candidate}' (${err.message}), using fallback`, "gameManager");
        safeRelative = this.sanitizeRelativePath(fallbackRelative);
      }
      const absolutePath = path.resolve(this.minecraftDir, safeRelative);
      const storage = safeRelative.split(/[\\/]/).filter(Boolean).pop() || this.normaliseInstanceKey(fallbackName);
      return {
        relative: safeRelative.replace(/\\/g, "/"),
        absolute: absolutePath,
        storage
      };
    }

    resolveMinecraftVersion(instance) {
      const loader = instance?.loader || {};
      const legacyLoader = instance?.loadder || {};
      const version = loader.minecraft
        || loader.minecraft_version
        || legacyLoader.minecraft_version
        || instance?.minecraftVersion
        || instance?.baseVersion
        || instance?.version
        || instance?.id
        || "latest_release";
      return version.toString();
    }

    resolveDownloadTask(descriptor, defaultRelativePath, baseDir) {
      if (!descriptor)
        return null;
      const result = typeof descriptor === "string" ? { url: descriptor } : descriptor;
      const url = result?.url || result?.href || (typeof descriptor === "string" ? descriptor : undefined);
      if (!url)
        return null;
      const relativePath = result?.path || result?.name || defaultRelativePath;
      if (!relativePath)
        return null;
      const safeRelative = this.sanitizeRelativePath(relativePath);
      const destination = path.resolve(baseDir, safeRelative);
      if (!destination.startsWith(path.resolve(baseDir))) {
        throw new Error(`Resolved path escapes base directory: ${destination}`);
      }
      return {
        url,
        destination,
        sha1: result?.sha1 || result?.hash || result?.checksum,
        size: result?.size
      };
    }

    async hashFile(filePath) {
      return new Promise((resolve, reject) => {
        const hash = crypto.createHash("sha1");
        const stream = fs.createReadStream(filePath);
        stream.on("error", reject);
        stream.on("data", data => hash.update(data));
        stream.on("end", () => resolve(hash.digest("hex")));
      });
    }

    async isFileUpToDate(destination, sha1) {
      if (!fs.existsSync(destination))
        return false;
      if (!sha1 || remoteConfig?.validateChecksums === false)
        return true;
      try {
        const localHash = await this.hashFile(destination);
        return localHash === this.stripShaPrefix(sha1);
      } catch (err) {
        berry.error(`Failed to verify checksum for ${destination}: ${err.message}`, "gameManager");
        return false;
      }
    }

    async downloadTask(task) {
      if (!task)
        return;
      await fs.promises.mkdir(path.dirname(task.destination), { recursive: true });
      berry.debug(`{remote:download:start} url=${task.url} dest=${task.destination}`, "gameManager");
      if (await this.isFileUpToDate(task.destination, task.sha1)) {
        berry.debug(`{remote:download:skip} ${task.destination} already up to date`, "gameManager");
        return;
      }
      ensureFetchPolyfill();
      const response = await axios.get(task.url, {
        responseType: "stream",
        timeout: 2147483647,
        httpsAgent: new https.Agent({ keepAlive: true })
      });
      await new Promise((resolve, reject) => {
        const writer = fs.createWriteStream(task.destination);
        response.data.pipe(writer);
        writer.on("finish", resolve);
        writer.on("error", reject);
      });
      berry.debug(`{remote:download:complete} dest=${task.destination}`, "gameManager");
      if (task.sha1 && remoteConfig?.validateChecksums !== false) {
        const localHash = await this.hashFile(task.destination);
        if (localHash !== this.stripShaPrefix(task.sha1)) {
          throw new Error(`Checksum mismatch for ${task.destination}`);
        }
      }
    }

    async syncRemoteResources(instance, profile, gameDir) {
      await fs.promises.mkdir(gameDir, { recursive: true });

      const tasks = [];

      const mods = Array.isArray(instance.mods) ? instance.mods : [];
      mods.forEach((mod) => {
        const fallbackName = mod?.name || path.basename((mod?.url || "").split("?")[0] || "");
        const defaultRelative = mod?.path || path.join("mods", fallbackName);
        try {
          const task = this.resolveDownloadTask(mod, defaultRelative, gameDir);
          task && tasks.push({ ...task, label: fallbackName });
        } catch (err) {
          berry.error(`Skipping mod due to invalid path: ${err.message}`, "gameManager");
        }
      });

      const extraFiles = Array.isArray(instance.files) ? instance.files : [];
      extraFiles.forEach((file) => {
        const fallbackName = file?.name || path.basename((file?.url || "").split("?")[0] || "");
        const defaultRelative = file?.path || fallbackName;
        try {
          const task = this.resolveDownloadTask(file, defaultRelative, gameDir);
          task && tasks.push({ ...task, label: fallbackName });
        } catch (err) {
          berry.error(`Skipping file due to invalid path: ${err.message}`, "gameManager");
        }
      });

      if (!tasks.length) {
        berry.debug("{remote:tasks} no remote resources to download", "gameManager");
        return gameDir;
      }

      this.sendProgress({ type: "remote", task: 0, total: tasks.length });
      berry.debug(`{remote:tasks} prepared ${tasks.length} download task(s)`, "gameManager");
      let completed = 0;
      for (const task of tasks) {
        berry.debug(`{remote:download:queue} file=${task.label} url=${task.url}`, "gameManager");
        await this.downloadTask(task);
        completed++;
        this.sendProgress({ type: "remote", task: completed, total: tasks.length, file: task.label });
      }
      berry.debug("{remote:tasks} all downloads completed", "gameManager");
      return gameDir;
    }

    extractJavaVersion(component) {
      if (!component || typeof component !== "string")
        return null;
      const match = component.match(/(\d+)/);
      return match ? match[1] : null;
    }

    buildMemoryOptions(profile, instance) {
      const fallback = Number(profile?.memory || instance?.memory || remoteConfig?.defaultMemory || 4096);
      const max = Number.isFinite(fallback) && fallback > 0 ? fallback : 4096;
      const min = Math.max(max - 512, 512);
      return {
        min: `${min}M`,
        max: `${max}M`
      };
    }

    buildLoaderOptions(instance, storageName, targetVersion) {
      const loader = instance?.loader || {};
      const legacyLoader = instance?.loadder || {};
      const loaderType = loader.type || legacyLoader.loadder_type;
      if (!loaderType) {
        return {
          enable: false,
          type: null,
          build: "latest",
          path: "./loader"
        };
      }
      const type = String(loaderType || "").toLowerCase();
      const build = String(loader.version || loader.build || legacyLoader.loadder_version || "latest").toLowerCase();
      const minecraftVersion = loader.minecraft
        || loader.minecraft_version
        || legacyLoader.minecraft_version
        || targetVersion
        || this.resolveMinecraftVersion(instance);
      const loaderFolder = storageName ? path.join("loader", storageName) : path.join("loader", instance?.id || type);
      const loaderPath = loaderFolder.replace(/\\/g, "/");
      const options = {
        enable: true,
        type,
        build,
        version: minecraftVersion.toString(),
        path: loaderPath
      };
      const installer = loader.installer
        || legacyLoader.installer
        || instance.installer
        || instance.installerUrl;
      if (installer) {
        options.installer = installer;
      }
      return options;
    }

    resolveAuthenticator(account) {
      if (account?.profile) {
        try {
          return msmc.getMCLC().getAuth(account.profile);
        } catch (error) {
          berry.error(`Failed to convert MSMC profile to authenticator: ${error?.message || error}`, "gameManager");
        }
      }

      if (typeof account === "string") {
        return this.createOfflineAuthenticator(account);
      }

      const fallbackName = account?.profile?.name
        || account?.username
        || `Player${Math.floor(Math.random() * 1000) + 100}`;
      return this.createOfflineAuthenticator(fallbackName);
    }

    createOfflineAuthenticator(name) {
      const uuid = crypto.randomUUID().replace(/-/g, "");
      return {
        access_token: "0",
        client_token: crypto.randomUUID(),
        uuid,
        name,
        meta: {
          type: "offline",
          demo: false
        },
        user_properties: "{}"
      };
    }

    sendProgress(payload) {
      if (!win || win.isDestroyed()) {
        return;
      }
      win.webContents.send("progress", payload);
    }

    attachLauncherEvents(launcher, instanceName) {
      berry.debug(`[launcher] Attaching event listeners for ${instanceName}`, "gameManager");
      launcher.on("progress", (progress, total, element) => {
        const type = typeof element === "string"
          ? element
          : element?.type || element?.name || "download";
        const safeTotal = total && Number.isFinite(total) && total > 0 ? total : 1;
        const safeTask = Number.isFinite(progress) ? progress : 0;
        berry.debug(`{launcher:progress} ${instanceName} type=${type} task=${safeTask} total=${safeTotal}`, "gameManager");
        this.sendProgress({ type, task: safeTask, total: safeTotal });
      });
      launcher.on("extract", (entry) => {
        berry.debug(`{launcher:extract} ${instanceName} entry=${entry}`, "gameManager");
        this.sendProgress(`Extraction ${entry}`);
      });
      launcher.on("patch", (message) => {
        berry.debug(`{launcher:patch} ${instanceName} message=${message}`, "gameManager");
        this.sendProgress(message);
      });
      launcher.on("speed", (speed) => {
        if (Number.isFinite(speed)) {
          berry.debug(`{launcher:speed} ${instanceName} speed=${speed}`, "gameManager");
          this.sendProgress(`Vitesse de téléchargement : ${Math.round(speed)} kB/s`);
        }
      });
      launcher.on("estimated", (eta) => {
        if (Number.isFinite(eta)) {
          berry.debug(`{launcher:eta} ${instanceName} seconds=${eta}`, "gameManager");
          this.sendProgress(`Temps restant estimé : ${Math.round(eta)} s`);
        }
      });
      launcher.on("data", (line) => {
        if (typeof line === "string") {
          const preview = line.length > 120 ? `${line.slice(0, 117)}…` : line;
          berry.debug(`{launcher:data} ${instanceName} line=${preview}`, "gameManager");
          process.stdout.write(line);
        }
        if (win && !win.isDestroyed() && win.isVisible()) {
          this.sendProgress({ action: "ui", state: true });
          win.hide();
        }
      });
      launcher.on("close", () => {
        berry.debug(`{launcher:close} ${instanceName}`, "gameManager");
        berry.log("Minecraft closed", "gameManager");
        this.alreadyLaunched = false;
        this.sendProgress({ action: "ui", state: false });
        if (win && !win.isDestroyed() && !win.isVisible()) {
          win.show();
        }
      });
      launcher.on("error", (error) => {
        berry.debug(`{launcher:error} ${instanceName} -> ${error?.message || error}`, "gameManager");
        berry.error(error, "gameManager");
        this.sendProgress({ type: "error", error: error?.message || String(error) });
        if (win && !win.isDestroyed() && !win.isVisible()) {
          win.show();
        }
      });
    }

    async launch(arg) {
      ensureFetchPolyfill();
      const instance = arg?.remote || arg || {};
      const profile = arg?.profile || {};
      const instanceName = profile?.appearance?.name || instance?.name || instance?.id || "Minecraft";
      const authenticator = this.resolveAuthenticator(arg?.account);
      const instancePaths = this.resolveInstancePaths(instance, profile, instanceName);

      try {
        berry.log(`Preparing to launch ${instanceName}`, "gameManager");
        this.sendProgress("Synchronising files with remote server");
        await this.syncRemoteResources(instance, profile, instancePaths.absolute);
      } catch (err) {
        berry.error(`Failed to synchronise resources: ${err?.message || err}`, "gameManager");
        throw { code: 779, error: err?.message || err };
      }

      const memory = this.buildMemoryOptions(profile, instance);
      const javaVersion = this.extractJavaVersion(instance?.javaComponent || instance?.java);
      const targetVersion = this.resolveMinecraftVersion(instance);
      const loader = this.buildLoaderOptions(instance, instancePaths.storage, targetVersion);

      const launcherOptions = {
        path: this.minecraftDir.replace(/\\/g, "/"),
        authenticator,
        version: targetVersion,
        instance: instancePaths.storage,
        verify: Boolean(instance.verify ?? instance?.verification?.files ?? instance?.verification?.mods ?? false),
        ignored: Array.isArray(instance.ignored)
          ? instance.ignored.map((entry) => {
            try {
              return this.sanitizeRelativePath(entry).replace(/\\/g, "/");
            } catch (error) {
              berry.error(`Ignoring invalid ignored entry '${entry}': ${error.message}`, "gameManager");
              return null;
            }
          }).filter(Boolean)
          : [],
        JVM_ARGS: Array.isArray(instance.jvmArgs) ? instance.jvmArgs : [],
        GAME_ARGS: Array.isArray(instance.gameArgs) ? instance.gameArgs : [],
        memory,
        loader,
      };

      if (!loader.enable) {
        delete launcherOptions.loader;
      }

      const timeout = Number(instance.timeout || remoteConfig?.timeout);
      if (Number.isFinite(timeout) && timeout > 0) {
        launcherOptions.timeout = timeout;
      }

      if (javaVersion) {
        launcherOptions.java = {
          version: javaVersion,
          type: "jre",
          path: null
        };
      }

      const launcher = new Launch();
      this.attachLauncherEvents(launcher, instanceName);

      try {
        berry.log(`Starting Minecraft launch for ${instanceName}`, "gameManager");
        await launcher.Launch(launcherOptions);
        this.alreadyLaunched = true;
        berry.log(`Commande de lancement envoyée pour ${instanceName}`, "gameManager");
        this.sendProgress("Launching");
        this.sendProgress({ type: "update", message: "Lancement du jeu..." });
      } catch (err) {
        berry.error(`Failed to start Minecraft: ${err?.message || err}`, "gameManager");
        throw { code: 580, error: err?.message || err };
      }
    }
  }

  const Minecraft = new GameManager();

  ipcMain.on("launch", async (event, arg) => {
    Minecraft.sendProgress({ action: "ui", state: true });
    try {
      await Minecraft.launch(arg);
    } catch (err) {
      Minecraft.sendProgress({ type: "error", error: err?.error || err?.message || String(err) });
      Minecraft.sendProgress({ action: "ui", state: false });
    }
  });
};
