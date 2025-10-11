const fs = require("fs");
const path = require("path");
const fetch = require("axios");
const { app, ipcMain } = require("electron");
const remoteConfig = require("../config/remoteServer.json");

const low = require("lowdb");
const FileSync = require("lowdb/adapters/FileSync");
const adapter = new FileSync(path.join(app.getPath("userData"), "profiles.json"));
const db = low(adapter)

const berry = require("./logger")();

function normaliseInstanceKey(value) {
  const raw = (value ?? "").toString().trim();
  const safe = raw.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return safe || "instance";
}

function buildDefaultInstanceDirectory(instance) {
  const remotePath = typeof instance?.remotePath === "string" ? instance.remotePath.trim() : "";
  if (remotePath) {
    return remotePath.replace(/^([/\\])+/g, "").replace(/\\/g, "/");
  }
  const fallbackKey = instance?.id || instance?.name;
  const folder = normaliseInstanceKey(fallbackKey);
  return `instances/${folder}`;
}

db.defaults({ profiles: [] }).write();

let [appData, minecraftDir, versionsDir] = [];

if (process.platform == "win32") {
  appData = process.env.APPDATA;
  minecraftDir = path.join(appData, ".minecraft");
  versionsDir = path.join(minecraftDir, "versions");
} else if (process.platform == "darwin") {
  appData = process.env.HOME;
  minecraftDir = path.join(appData, "Library", "Application Support", "minecraft");
  versionsDir = path.join(minecraftDir, "versions");
} else if (process.platform == "linux") {
  appData = process.env.HOME;
  minecraftDir = path.join(appData, ".minecraft");
  versionsDir = path.join(minecraftDir, "versions");
} else {
  // TO-DO - add popup for error
  throw new Error("Unsupported platform");
}

module.exports = (win) => {
  class VersionManager {
    constructor() {
      this.versions = [];
      this.latest = {};
      this.selectedVersion = null;
      this.selectedProfile = null;
      this.doesExist = false;
      this.active = false;
      this.remoteVersions = new Map();
    }

    async init() {
      try {
        if (!fs.existsSync(versionsDir)) {
          fs.mkdirSync(versionsDir, { recursive: true });
        }
      } catch (e) { 
        berry.error("Couldn't create versions directory!!! Stack:\n" + e.stack, "versionManager");
      }
      console.time("loadVersions");
      await this.loadVersions();
      await this.loadProfiles();
      ipcManager();
    }

    async loadVersions() {
      const manifest = await this.fetchRemoteManifest();
      const remoteInstances = Array.isArray(manifest?.instances)
        ? manifest.instances
        : Array.isArray(manifest?.versions)
          ? manifest.versions
          : [];
      if (!remoteInstances.length) {
        berry.error("Remote server returned no instances", "versionManager");
      }
      this.remoteVersions = new Map();
      const versions = remoteInstances.map((instance) => {
        if (!instance?.id) {
          return undefined;
        }
        this.remoteVersions.set(instance.id, instance);
        return {
          id: instance.id,
          java: instance.javaComponent
            || instance.java
            || instance.javaVersion
            || null,
          releaseTime: instance?.releaseTime
            || instance?.updatedAt
            || instance?.createdAt
            || new Date().toISOString(),
          type: instance?.type || "release",
          displayName: instance?.name || instance?.displayName || instance.id,
          minecraftVersion: instance?.minecraftVersion || instance?.baseVersion || null,
          loader: instance?.loader || null,
          remote: instance,
        };
      }).filter(Boolean);
      this.latest = this.resolveLatest(manifest, versions);
      this.versions = versions;
      await this.syncProfilesFromRemote(remoteInstances, this.latest?.release);
    }

    resolveLatest(manifest, versions = []) {
      if (!manifest)
        return { release: versions[0]?.id };
      if (manifest.latest && typeof manifest.latest === "object")
        return manifest.latest;
      if (typeof manifest.latest === "string")
        return { release: manifest.latest };
      if (manifest.default && typeof manifest.default === "string")
        return { release: manifest.default };
      return { release: versions[0]?.id };
    }

    async fetchRemoteManifest() {
      const manifestUrl = remoteConfig?.manifestUrl;
      if (!manifestUrl) {
        berry.error("Remote server manifestUrl is not configured", "versionManager");
        return {};
      }
      try {
        const response = await fetch.get(manifestUrl, {
          timeout: remoteConfig?.timeout || 15000
        });
        return response.data || {};
      } catch (err) {
        berry.error("Failed to fetch remote manifest", "versionManager");
        berry.error(err.stack || err.toString(), "versionManager");
        return {};
      }
    }

    async syncProfilesFromRemote(remoteInstances, latestId) {
      const existingProfiles = await db.get("profiles").value() || [];
      const existingMap = new Map(existingProfiles.map(profile => [profile.version, profile]));
      const userSelectedProfile = existingProfiles.find(profile => profile.isSelected);
      const defaultMemory = remoteConfig?.defaultMemory || 4096;
      const newProfiles = [];
      let hasSelected = false;
      remoteInstances.forEach((instance, index) => {
        const existing = existingMap.get(instance.id) || {};
        const appearanceName = instance?.name || instance?.displayName || existing?.appearance?.name || instance.id;
        const icon = instance?.icon || existing?.appearance?.icon || "glass";
        const dimensions = existing?.dimensions || {
          height: 600,
          width: 720
        };
        const directory = existing?.directory || instance?.gameDirectory || buildDefaultInstanceDirectory(instance);
        const memory = existing?.memory || instance?.memory || defaultMemory;
        const profile = {
          version: instance.id,
          type: instance?.type || "release",
          memory,
          dimensions,
          directory,
          appearance: {
            icon,
            name: appearanceName,
          },
          isSelected: false,
          latest: !!(latestId && instance.id === latestId),
        };
        profile.acronym = appearanceName.replace(/\s/g, "").toLowerCase();
        if (!hasSelected && userSelectedProfile && userSelectedProfile.version === instance.id) {
          profile.isSelected = true;
          hasSelected = true;
        } else if (!hasSelected && latestId && instance.id === latestId) {
          profile.isSelected = true;
          hasSelected = true;
        } else if (!hasSelected && !userSelectedProfile && index === 0) {
          profile.isSelected = true;
          hasSelected = true;
        }
        newProfiles.push(profile);
      });
      if (!newProfiles.some(profile => profile.isSelected) && newProfiles[0]) {
        newProfiles[0].isSelected = true;
      }
      await db.set("profiles", newProfiles).write();
      this.profiles = newProfiles;
      this.selectedProfile = newProfiles.find(profile => profile.isSelected)?.appearance?.name || null;
      this.selectedVersion = newProfiles.find(profile => profile.isSelected)?.version || null;
    }

    async loadProfiles() {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      let profiles = await db.get("profiles").value();
      this.profiles = profiles;
      this.selectedProfile = profiles.find(profile => profile.isSelected)?.appearance?.name || null;
      this.selectedVersion = profiles.find(profile => profile.isSelected)?.version || null;
    }

    async addProfile() {
      berry.log("Blocked attempt to add a local profile while remote management is enabled", "versionManager");
      return { status: "error", message: "Custom profiles are disabled for this launcher." };
    }

    async editProfile(profile) {
      if (!profile || !profile.acronym) {
        return { status: "error", message: "Profile data is invalid" };
      }
      const dbProfile = await db.get("profiles").find({ acronym: profile.acronym }).value();
      if (!dbProfile) {
        return { status: "error", message: "Profile does not exist" };
      }
      const updatedProfile = {
        ...dbProfile,
        memory: profile.memory || dbProfile.memory,
        dimensions: profile.dimensions || dbProfile.dimensions,
        directory: profile.directory || dbProfile.directory,
      };
      await db.get("profiles").find({ acronym: profile.acronym }).assign(updatedProfile).write();
      this.profiles = await db.get("profiles").value();
      return this.profiles;
    }

    async selectProfile(profileName) {
      let ifExists = await db.get("profiles").find({
        appearance: {
          name: profileName
        }
      }).value();
      if (!ifExists)
        return { status: "error", message: "Profile not found" };
      await db.get("profiles").find({ isSelected: true}).assign({ isSelected: false }).write();
      await db.get("profiles").find({
        appearance: {
          name: profileName
        }
      }).assign({ isSelected: true }).write();
      let prfs = await db.get("profiles").value();
      this.profiles = prfs;
      this.selectedProfile = profileName;
      berry.log("Selected profile " + profileName, "versionManager");
      return this.profiles;
    }

    async deleteProfile(profileName) {
      berry.log("Blocked attempt to delete a local profile while remote management is enabled", "versionManager");
      return { status: "error", message: "Profiles supplied by the server cannot be removed." };
    }

    async getProfiles() {
      return await db.get("profiles").value();
    }

    async getVersions() {
      if (!this.versions[0])
        await this.loadVersions();
      return this.versions.sort((a, b) => {
        if (a.releaseTime > b.releaseTime)
          return -1;
        if (a.releaseTime < b.releaseTime)
          return 1;
        return 0;
      });
    }

    getSelectedVersion() {
      return this.selectedVersion;
    }

    getSelectedProfile() {
      return this.selectedProfile;
    }

    getLatestVersion() {
      return this.latest;
    }

    getRemoteData(versionId) {
      return this.remoteVersions.get(versionId);
    }
  }

  const versionManager = new VersionManager();
  versionManager.init();

  async function ipcManager() {
    berry.log("Starting IPC modules of versionManager", "versionManager");

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    ipcMain.handle("getProfiles", async () => {
      return await versionManager.getProfiles();
    });
    
    ipcMain.handle("getVersions", async () => {
      return await versionManager.getVersions();
    });
      
    ipcMain.on("getSelectedVersion", (event) => {
      event.reply("selectedVersion", versionManager.getSelectedVersion());
    });

    ipcMain.on("getSelectedProfile", (event) => {
      event.reply("selectedProfile", versionManager.getSelectedProfile());
    });

    ipcMain.on("getLatestVersion", (event) => {
      event.reply("latestVersion", versionManager.getLatestVersion());
    });

    ipcMain.on("addProfile", async (event, arg) => {
      event.reply("profiles", (await versionManager.addProfile(arg)));
    });

    ipcMain.on("editProfile", async (event, arg) => {
      event.reply("profiles", (await versionManager.editProfile(arg)));
    });

    ipcMain.on("selectProfile", async (event, arg) => {
      event.reply("profiles", (await versionManager.selectProfile(arg)));
    });

    ipcMain.on("deleteProfile", async (event, arg) => {
      event.reply("profiles", (await versionManager.deleteProfile(arg)));
    });

    function pong() {
      win.webContents.send("pong", { from: "versionManager", call: ["getVersions", "getProfiles"] });
    };

    ipcMain.on("ping", pong);
    pong();
  }
}
