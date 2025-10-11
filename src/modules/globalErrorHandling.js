"use strict";

const suppressedPromises = new WeakSet();
let initialized = false;

function isTerminatedFetchError(reason) {
  if (!reason) {
    return false;
  }

  if (typeof reason === "string") {
    return reason.toLowerCase().includes("terminated");
  }

  const message = typeof reason.message === "string" ? reason.message : "";
  const stack = typeof reason.stack === "string" ? reason.stack : "";
  const combined = `${message}\n${stack}`.toLowerCase();

  if (combined.includes("terminated")) {
    return true;
  }

  const code = typeof reason.code === "string" ? reason.code.toUpperCase() : "";
  const name = typeof reason.name === "string" ? reason.name.toLowerCase() : "";

  return code === "ABORT_ERR" || name === "aborterror";
}

function safelyHandlePromise(promise) {
  if (!promise || typeof promise.catch !== "function" || suppressedPromises.has(promise)) {
    return;
  }

  promise.catch(() => {});
  suppressedPromises.add(promise);
}

function setupGlobalErrorHandling(logger) {
  if (initialized) {
    return;
  }

  const emitDebug = (message) => {
    if (logger && typeof logger.debug === "function") {
      logger.debug(message, "globalErrorHandling");
    } else {
      console.debug(message);
    }
  };

  const emitError = (message) => {
    if (logger && typeof logger.error === "function") {
      logger.error(message, "globalErrorHandling");
    } else {
      console.error(message);
    }
  };

  const emitWarn = (message) => {
    if (logger && typeof logger.log === "function") {
      logger.log(message, "globalErrorHandling");
    } else {
      console.warn(message);
    }
  };

  process.on("unhandledRejection", (reason, promise) => {
    if (isTerminatedFetchError(reason)) {
      emitDebug("Suppressed undici fetch termination rejection.");
      safelyHandlePromise(promise);
      return;
    }

    const description =
      reason && typeof reason === "object"
        ? reason.stack || reason.message || reason.toString()
        : String(reason);

    emitError(`Unhandled promise rejection: ${description}`);
  });

  process.on("rejectionHandled", (promise) => {
    if (suppressedPromises.has(promise)) {
      suppressedPromises.delete(promise);
    }
  });

  process.on("warning", (warning) => {
    if (
      warning &&
      warning.name === "UnhandledPromiseRejectionWarning" &&
      typeof warning.message === "string" &&
      warning.message.toLowerCase().includes("terminated")
    ) {
      emitDebug("Filtered undici fetch termination warning.");
      return;
    }

    emitWarn(warning.stack || warning.message || warning);
  });

  initialized = true;
}

module.exports = {
  setupGlobalErrorHandling,
};

