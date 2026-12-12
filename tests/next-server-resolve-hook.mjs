// Node's ESM resolver does not map the extensionless "next/server" import
// that these route modules use. Rewrite it to the file Next actually ships.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") {
    return nextResolve("next/server.js", context);
  }
  return nextResolve(specifier, context);
}
