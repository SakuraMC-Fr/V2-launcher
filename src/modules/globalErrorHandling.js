"use strict";

const suppressedPromises = new WeakSet();
let initialized = false;
let originalEmitWarning = null;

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

function shouldSuppressWarningPayload(warning, options) {
  if (isTerminatedFetchError(warning)) {
    return true;
  }

  const parts = [];

  if (typeof warning === "string") {
    parts.push(warning);
  } else if (warning && typeof warning === "object") {
    if (typeof warning.message === "string") {
      parts.push(warning.message);
    }
    if (typeof warning.stack === "string") {
      parts.push(warning.stack);
    }
    if (typeof warning.name === "string") {
      parts.push(warning.name);
    }
    if (typeof warning.code === "string") {
      parts.push(warning.code);
    }
  }

  const normaliseOptionValue = (value) => {
    if (!value) {
      return;
    }
    if (typeof value === "string") {
      parts.push(value);
      return;
    }
    if (typeof value === "object") {
      Object.keys(value).forEach((key) => {
        const optionValue = value[key];
        if (typeof optionValue === "string") {
          parts.push(optionValue);
        }
      });
    }
  };

  if (Array.isArray(options)) {
    options.forEach(normaliseOptionValue);
  } else {
    normaliseOptionValue(options);
  }

  if (parts.length === 0) {
    return false;
  }

  const combined = parts.join("\n").toLowerCase();
  return combined.includes("terminated");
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

  if (!originalEmitWarning) {
    originalEmitWarning = process.emitWarning.bind(process);
  }

  process.emitWarning = function patchedEmitWarning(warning, ...args) {
    if (shouldSuppressWarningPayload(warning, args)) {
      emitDebug("Filtered undici fetch termination warning.");
      return;
    }

    if (logger && typeof logger.log === "function") {
      try {
        const payload =
          typeof warning === "string"
            ? warning
            : warning && typeof warning === "object"
              ? warning.stack || warning.message || warning.toString()
              : String(warning);
        logger.log(payload, "globalErrorHandling");
      } catch (error) {
        console.warn(error);
      }
    }

    return originalEmitWarning(warning, ...args);
  };

  initialized = true;
}

module.exports = {
  setupGlobalErrorHandling,
};

