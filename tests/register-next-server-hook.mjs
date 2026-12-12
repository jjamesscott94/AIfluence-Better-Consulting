import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./next-server-resolve-hook.mjs", pathToFileURL("./tests/"));
