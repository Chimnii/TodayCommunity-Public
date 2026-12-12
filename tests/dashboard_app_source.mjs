import { readFile } from "node:fs/promises";

const [app, routes] = await Promise.all([
  readFile(new URL("../dashboard/app.js", import.meta.url), "utf8"),
  readFile(new URL("../dashboard/archive-routes.js", import.meta.url), "utf8"),
]);

// The VM harnesses use the browser's module bindings without running startup.
export const dashboardAppSource = `${routes.replace(/^export /gm, "")}\n${app
  .replace(/^import .* from "\.\/archive-routes\.js";\r?\n/m, "")
  .replace(/\binitialize\(\);\s*$/, "")}`;
