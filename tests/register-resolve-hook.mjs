import { register } from "node:module";

const hookUrl = new URL("./resolve-cjs-hook.mjs", import.meta.url);
register(hookUrl, {
  parentURL: import.meta.url,
});
