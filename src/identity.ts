import {createRequire} from "node:module";

export const AGENT_NAME = "Ollama Agent";
export const {name: PACKAGE_NAME, version: AGENT_VERSION}: {name: string; version: string} =
    createRequire(import.meta.url)("../package.json");
