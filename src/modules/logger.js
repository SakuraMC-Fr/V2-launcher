"use strict";

const { createWriteStream } = require("fs");
const { app } = require("electron");
const { join } = require("path");

require("colors");

const date = new Date().toLocaleDateString("en-US", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
}).replace(/[/]/g, "-").replace(/[,]/g, "").replace(/[:]/g, "-");

const icons = {
  info: " i ".bgBlue,
  error: " x ".bgRed,
  debug: " ? ".bgMagenta,
};

function isTruthyFlag(value) {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    const normalised = value.trim().toLowerCase();
    return ["1", "true", "yes", "on", "y", "enable", "enabled"].includes(normalised);
  }
  return false;
}

const debugEnabled = isTruthyFlag(process.env.V2_LAUNCHER_DEBUG)
  || isTruthyFlag(process.env.DEBUG)
  || isTruthyFlag(process.env.DEBUG_FETCH)
  || isTruthyFlag(process.env.V2_LAUNCHER_DEBUG_FETCH);

function normaliseMessage(message) {
  if (message instanceof Error) {
    return message.stack || `${message.name}: ${message.message}`;
  }
  if (typeof message === "object" && message !== null) {
    try {
      return JSON.stringify(message);
    } catch (err) {
      return String(message);
    }
  }
  return String(message);
}

module.exports = () => {
  try {
    const logFile = join(app.getPath("logs"), `${date}.log`);
    const logStream = createWriteStream(logFile, { flags: "a" });

    const writeLine = (prefix, message) => {
      const time = new Date().toLocaleTimeString();
      const formatted = `[ ${prefix} ] [ ${time} ] ${message}\n`;
      if (app.isPackaged) {
        logStream.write(formatted);
      }
    };

    return {
      log: (message) => {
        try {
          if (message === "$1") {
            logStream.write("\n\n");
            return;
          }
          const text = normaliseMessage(message);
          console.log(`${icons.info} ${text}`);
          writeLine("i", text);
        } catch (error) {
          console.error(error);
        }
      },
      error: (message) => {
        try {
          const text = normaliseMessage(message);
          console.error(`${icons.error} ${text}`);
          writeLine("x", text);
        } catch (error) {
          console.error(error);
        }
      },
      debug: (message) => {
        if (!debugEnabled) {
          return;
        }
        try {
          const text = normaliseMessage(message);
          console.log(`${icons.debug} ${text}`);
          writeLine("d", text);
        } catch (error) {
          console.error(error);
        }
      },
    };
  } catch (error) {
    console.error(error);
    return {
      log: console.log.bind(console),
      error: console.error.bind(console),
      debug: debugEnabled ? console.log.bind(console) : () => {},
    };
  }
};

