"use strict";

let ensured = false;

function bindGlobal(name, value) {
  if (typeof value === "undefined" || value === null) {
    return;
  }
  if (typeof globalThis !== "undefined" && typeof globalThis[name] === "undefined") {
    globalThis[name] = value;
  }
  if (typeof global !== "undefined" && typeof global[name] === "undefined") {
    global[name] = value;
  }
}

function ensureFetchPolyfill() {
  if (ensured && typeof globalThis.fetch === "function") {
    return;
  }

  if (typeof globalThis.fetch === "function") {
    ensured = true;
    return;
  }

  let undici;
  try {
    undici = require("undici");
  } catch (error) {
    const detail = error && error.message ? `: ${error.message}` : "";
    throw new Error(`Unable to install Fetch polyfill from 'undici'${detail}`);
  }

  const { fetch, Headers, Request, Response, FormData, File, Blob } = undici;

  if (typeof fetch !== "function") {
    throw new Error("'undici' did not provide a fetch implementation");
  }

  const boundFetch = fetch.bind(globalThis);
  globalThis.fetch = boundFetch;
  if (typeof global !== "undefined") {
    global.fetch = boundFetch;
  }

  bindGlobal("Headers", Headers);
  bindGlobal("Request", Request);
  bindGlobal("Response", Response);
  bindGlobal("FormData", FormData);
  bindGlobal("File", File);
  bindGlobal("Blob", Blob);

  ensured = true;
}

ensureFetchPolyfill();

module.exports = {
  ensureFetchPolyfill,
};

