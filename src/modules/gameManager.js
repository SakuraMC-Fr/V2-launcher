const { app, ipcMain } = require("electron");
const msmc = require("msmc");
const path = require("path");
const axios = require("axios");
const https = require("https");
const http = require("http");
const { URL } = require("url");
const fs = require("fs");
const crypto = require("crypto");

// Polyfill fetch on Node runtimes that do not expose a WHATWG implementation (ex: Electron < 20)
function installFetchPolyfill() {
  try {
    if (typeof globalThis.fetch !== "function" || typeof globalThis.ReadableStream === "undefined") {
      const { fetch, Headers, Request, Response, FormData, File, Blob } = require("undici");
      globalThis.fetch = globalThis.fetch || fetch;
      if (!globalThis.Headers && Headers) globalThis.Headers = Headers;
      if (!globalThis.Request && Request) globalThis.Request = Request;
      if (!globalThis.Response && Response) globalThis.Response = Response;
      if (!globalThis.FormData && FormData) globalThis.FormData = FormData;
      if (!globalThis.Blob && Blob) globalThis.Blob = Blob;
      if (!globalThis.File && File) globalThis.File = File;
    }
  } catch (error) {
    // Fallback to a minimal fetch implementation if undici is unavailable (e.g. network installs with Node < 18)
    if (typeof globalThis.fetch !== "function") {
      const MAX_REDIRECTS = 5;

      class SimpleHeaders {
        constructor(raw = {}) {
          this.map = new Map();
          Object.entries(raw).forEach(([key, value]) => {
            if (Array.isArray(value)) {
              this.map.set(key.toLowerCase(), value.join(", "));
            } else if (typeof value !== "undefined") {
              this.map.set(key.toLowerCase(), String(value));
            }
          });
        }

        get(name) {
          return this.map.get(String(name).toLowerCase()) ?? null;
        }

        has(name) {
          return this.map.has(String(name).toLowerCase());
        }

        forEach(callback) {
          for (const [key, value] of this.map.entries()) {
            callback(value, key, this);
          }
        }
      }

      class SimpleResponse {
        constructor(buffer, { statusCode, statusMessage, headers, url }) {
          this.ok = statusCode >= 200 && statusCode < 300;
          this.status = statusCode;
          this.statusText = statusMessage || "";
          this.url = url;
          this.headers = new SimpleHeaders(headers);
          this._buffer = buffer;
        }

        async arrayBuffer() {
          return this._buffer.buffer.slice(this._buffer.byteOffset, this._buffer.byteOffset + this._buffer.byteLength);
        }

        async text() {
          return this._buffer.toString("utf-8");
        }

        async json() {
          return JSON.parse(await this.text());
        }
      }

      const simpleFetch = async function fetchWithNode(resource, options = {}, redirectCount = 0) {
        if (redirectCount > MAX_REDIRECTS) {
          throw new Error("fetch: too many redirects");
        }

        const url = new URL(resource, options?.baseURL || undefined);
        const isHttps = url.protocol === "https:";
        const transport = isHttps ? https : http;
        const requestOptions = {
          method: options.method || "GET",
          headers: options.headers || {},
          timeout: options.timeout,
        };

        return new Promise((resolve, reject) => {
          const req = transport.request(url, requestOptions, (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", async () => {
              const buffer = Buffer.concat(chunks);
              const statusCode = res.statusCode || 0;
              if ([301, 302, 303, 307, 308].includes(statusCode) && res.headers.location && options.redirect !== "manual") {
                try {
                  const nextUrl = new URL(res.headers.location, url);
                  const nextOptions = {
                    ...options,
                    method: statusCode === 303 ? "GET" : options.method,
                  };
                  resolve(await simpleFetch(nextUrl.toString(), nextOptions, redirectCount + 1));
                  return;
                } catch (redirectError) {
                  reject(redirectError);
                  return;
                }
              }

              resolve(new SimpleResponse(buffer, {
                statusCode,
                statusMessage: res.statusMessage,
                headers: res.headers,
                url: url.toString(),
              }));
            });
          });

          req.on("error", reject);

          if (options.body) {
            if (Buffer.isBuffer(options.body) || typeof options.body === "string") {
              req.write(options.body);
            } else if (typeof options.body === "object") {
              req.write(JSON.stringify(options.body));
            }
          }

          req.end();
        });
      };

      globalThis.fetch = simpleFetch;
      if (!globalThis.Headers) globalThis.Headers = SimpleHeaders;
      if (!globalThis.Response) globalThis.Response = SimpleResponse;
    }
  }

  if (typeof globalThis.fetch !== "function") {
    throw new Error("Fetch API is not available and fallback polyfill could not be installed.");
  }
}

installFetchPolyfill();

const { Launch } = require("minecraft-java-core");
const remoteConfig = require("../config/remoteServer.json");

const berry = require("./logger")();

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
      if (await this.isFileUpToDate(task.destination, task.sha1))
        return;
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
      if (task.sha1 && remoteConfig?.validateChecksums !== false) {
        const localHash = await this.hashFile(task.destination);
        if (localHash !== this.stripShaPrefix(task.sha1)) {
          throw new Error(`Checksum mismatch for ${task.destination}`);
        }
      }
    }

    async syncRemoteResources(instance, profile) {
      const gameDir = profile?.directory || instance?.gameDirectory || this.minecraftDir;
      if (!fs.existsSync(gameDir)) {
        await fs.promises.mkdir(gameDir, { recursive: true });
      }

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
        return gameDir;
      }

      this.sendProgress({ type: "remote", task: 0, total: tasks.length });
      let completed = 0;
      for (const task of tasks) {
        await this.downloadTask(task);
        completed++;
        this.sendProgress({ type: "remote", task: completed, total: tasks.length, file: task.label });
      }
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

    buildLoaderOptions(instance) {
      const loader = instance?.loader || {};
      if (!loader.type) {
        return {
          enable: false,
          type: null,
          build: "latest",
          path: "./loader"
        };
      }
      const type = String(loader.type || "").toLowerCase();
      const build = String(loader.version || loader.build || "latest").toLowerCase();
      const loaderPath = path.join("loader", instance?.id || type).replace(/\\/g, "/");
      const options = {
        enable: true,
        type,
        build,
        path: loaderPath
      };
      const installer = loader.installer || instance.installer || instance.installerUrl;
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
      launcher.on("progress", (progress, total, element) => {
        const type = typeof element === "string"
          ? element
          : element?.type || element?.name || "download";
        const safeTotal = total && Number.isFinite(total) && total > 0 ? total : 1;
        const safeTask = Number.isFinite(progress) ? progress : 0;
        this.sendProgress({ type, task: safeTask, total: safeTotal });
      });
      launcher.on("extract", (entry) => {
        this.sendProgress(`Extraction ${entry}`);
      });
      launcher.on("patch", (message) => {
        this.sendProgress(message);
      });
      launcher.on("speed", (speed) => {
        if (Number.isFinite(speed)) {
          this.sendProgress(`Vitesse de téléchargement : ${Math.round(speed)} kB/s`);
        }
      });
      launcher.on("estimated", (eta) => {
        if (Number.isFinite(eta)) {
          this.sendProgress(`Temps restant estimé : ${Math.round(eta)} s`);
        }
      });
      launcher.on("data", (line) => {
        if (typeof line === "string") {
          process.stdout.write(line);
        }
        if (win && !win.isDestroyed() && win.isVisible()) {
          this.sendProgress({ action: "ui", state: true });
          win.hide();
        }
      });
      launcher.on("close", () => {
        berry.log("Minecraft closed", "gameManager");
        this.alreadyLaunched = false;
        this.sendProgress({ action: "ui", state: false });
        if (win && !win.isDestroyed() && !win.isVisible()) {
          win.show();
        }
      });
      launcher.on("error", (error) => {
        berry.error(error, "gameManager");
        this.sendProgress({ type: "error", error: error?.message || String(error) });
        if (win && !win.isDestroyed() && !win.isVisible()) {
          win.show();
        }
      });
    }

    async launch(arg) {
      const instance = arg?.remote || arg || {};
      const profile = arg?.profile || {};
      const instanceName = profile?.appearance?.name || instance?.name || instance?.id || "Minecraft";
      const authenticator = this.resolveAuthenticator(arg?.account);

      try {
        this.sendProgress("Synchronising files with remote server");
        await this.syncRemoteResources(instance, profile);
      } catch (err) {
        berry.error(`Failed to synchronise resources: ${err?.message || err}`, "gameManager");
        throw { code: 779, error: err?.message || err };
      }

      const memory = this.buildMemoryOptions(profile, instance);
      const javaVersion = this.extractJavaVersion(instance?.javaComponent || instance?.java);
      const loader = this.buildLoaderOptions(instance);

      const launcherOptions = {
        path: this.minecraftDir.replace(/\\/g, "/"),
        authenticator,
        version: instance.minecraftVersion || instance.id || "latest_release",
        instance: instanceName,
        verify: instance.verify ?? false,
        ignored: Array.isArray(instance.ignored) ? instance.ignored : [],
        JVM_ARGS: Array.isArray(instance.jvmArgs) ? instance.jvmArgs : [],
        GAME_ARGS: Array.isArray(instance.gameArgs) ? instance.gameArgs : [],
        memory,
        loader
      };

      if (!loader.enable) {
        delete launcherOptions.loader;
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
        await launcher.Launch(launcherOptions);
        this.alreadyLaunched = true;
        berry.log(`Launch command issued for ${instanceName}`, "gameManager");
        this.sendProgress("Launching");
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
