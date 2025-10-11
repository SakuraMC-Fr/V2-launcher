(function () {
  const MAX_ENTRIES = 500;
  const ENTRY_LEVELS = {
    log: "info",
    info: "info",
    warn: "warn",
    error: "error",
    debug: "debug",
    trace: "debug",
    dir: "info",
    table: "info",
  };

  const queue = [];
  const originalConsole = {};

  function normaliseValue(value) {
    if (typeof value === "string") {
      return value;
    }
    if (value instanceof Error) {
      return value.stack || `${value.name}: ${value.message}`;
    }
    if (typeof value === "undefined") {
      return "undefined";
    }
    if (value === null) {
      return "null";
    }
    if (typeof value === "object") {
      const seen = new WeakSet();
      try {
        return JSON.stringify(value, (key, nested) => {
          if (typeof nested === "object" && nested !== null) {
            if (seen.has(nested)) {
              return "[Circular]";
            }
            seen.add(nested);
          }
          return nested;
        }, 2);
      } catch (error) {
        return String(value);
      }
    }
    return String(value);
  }

  function buildEntry(level, args) {
    const text = args.length ? args.map(normaliseValue).join(" ") : "";
    return {
      level,
      text,
      timestamp: new Date(),
    };
  }

  function ensureContainer() {
    if (!document.body) {
      return null;
    }

    let container = document.querySelector(".console-log-container");
    if (!container) {
      container = document.createElement("section");
      container.className = "console-log-container";

      const header = document.createElement("header");
      header.className = "console-log-title";
      header.textContent = "Console";

      const content = document.createElement("div");
      content.className = "console-log-entries";

      container.appendChild(header);
      container.appendChild(content);
      document.body.appendChild(container);
    }

    return container.querySelector(".console-log-entries");
  }

  function renderEntry(target, entry) {
    if (!target) {
      return;
    }

    const line = document.createElement("div");
    line.className = `console-log-entry console-log-${entry.level}`;
    const time = entry.timestamp.toLocaleTimeString();
    line.textContent = `[${time}] ${entry.text}`.trim();

    target.appendChild(line);
    while (target.children.length > MAX_ENTRIES) {
      target.removeChild(target.firstChild);
    }

    target.parentElement?.classList.add("console-log-visible");
    target.scrollTop = target.scrollHeight;
  }

  function flushQueue() {
    const target = ensureContainer();
    if (!target) {
      return;
    }

    while (queue.length) {
      renderEntry(target, queue.shift());
    }
  }

  function record(level, args) {
    queue.push(buildEntry(level, args));
    flushQueue();
  }

  Object.keys(ENTRY_LEVELS).forEach((method) => {
    if (typeof console[method] !== "function") {
      return;
    }

    originalConsole[method] = console[method].bind(console);
    console[method] = (...args) => {
      originalConsole[method](...args);
      record(ENTRY_LEVELS[method], args);
    };
  });

  if (typeof console.clear === "function") {
    const originalClear = console.clear.bind(console);
    console.clear = () => {
      originalClear();
      const target = ensureContainer();
      if (target) {
        target.textContent = "";
        target.parentElement?.classList.remove("console-log-visible");
      }
    };
  }

  window.addEventListener("error", (event) => {
    if (typeof ErrorEvent !== "undefined" && event instanceof ErrorEvent) {
      record("error", [event.error || event.message]);
    } else {
      record("error", [event.message || "Unknown script error"]);
    }
  });

  window.addEventListener("unhandledrejection", (event) => {
    record("error", ["Unhandled promise rejection:", event.reason]);
  });

  if (document.readyState === "complete" || document.readyState === "interactive") {
    flushQueue();
  } else {
    document.addEventListener("DOMContentLoaded", flushQueue);
  }
})();
